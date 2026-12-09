//! The klex-machine MCP server on rmcp: tool registry, per-request push
//! capability handling, and the Push Notifications get/ack methods.

use std::collections::HashSet;
use std::sync::{Arc, LazyLock, Mutex};

use futures::FutureExt;
use indexmap::IndexMap;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, CustomRequest, CustomResult,
    DiscoverResult, ErrorCode, InitializeRequestParams, InitializeResult,
    ListResourceTemplatesResult, ListResourcesResult, ListToolsResult, PaginatedRequestParams,
    ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult, ServerConfig,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData as McpError, RoleServer, ServerHandler};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use tokio::sync::OnceCell;

use crate::desktop::service::DesktopService;
use crate::desktop::tools as desktop_tools;
use crate::filesystem::FilesystemService;
use crate::logger::Logger;
use crate::notifications::{
    NotificationStore, RecordKind, ShellExit, TrackedItem, desktop_control_changed_event,
    shell_exited_event, watcher_completed_event,
};
use crate::paths::{MachinePathResolver, display};
use crate::push::{
    ACK_METHOD, GET_METHOD, MISSING_CAPABILITY_CODE, SubscriptionManager, has_push_capability,
    missing_capability_data, missing_capability_message,
};
use crate::search::SearchService;
use crate::shell::{self, ShellService};
use crate::watchers::{self, WatcherHooks, WatcherService};

const PROTOCOL_VERSION_META_KEY: &str = "io.modelcontextprotocol/protocolVersion";
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

static SERVER_DEFINITION: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../definitions/server.json"))
        .expect("valid server definition")
});
static LOCAL_TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../definitions/local-tools.json"))
        .expect("valid tool definitions")
});
static PUSH_TOOLS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../definitions/push-tools.json"))
        .expect("valid tool definitions")
});

fn list_result(tools: &[Value]) -> ListToolsResult {
    serde_json::from_value(json!({ "tools": tools, "resultType": "complete" }))
        .expect("valid tool list")
}

static LOCAL_LIST: LazyLock<ListToolsResult> = LazyLock::new(|| list_result(&LOCAL_TOOLS));
static PUSH_LIST: LazyLock<ListToolsResult> = LazyLock::new(|| list_result(&PUSH_TOOLS));

fn with_desktop(accessibility: bool, base: &[Value]) -> Vec<Value> {
    desktop_tools::tools(accessibility)
        .iter()
        .chain(base)
        .cloned()
        .collect()
}

static DESKTOP_LISTS: LazyLock<[Vec<Value>; 4]> = LazyLock::new(|| {
    [
        with_desktop(false, &LOCAL_TOOLS),
        with_desktop(false, &PUSH_TOOLS),
        with_desktop(true, &LOCAL_TOOLS),
        with_desktop(true, &PUSH_TOOLS),
    ]
});

/// What the desktop offers for one request.
#[derive(Clone, Default)]
struct DesktopView {
    computer_use: bool,
    accessibility: bool,
    hint: Option<String>,
}

fn method_not_found() -> McpError {
    McpError::new(ErrorCode::METHOD_NOT_FOUND, "Method not found", None)
}

impl DesktopView {
    fn tools(&self, push: bool) -> &'static [Value] {
        if !self.computer_use {
            return if push { &PUSH_TOOLS } else { &LOCAL_TOOLS };
        }
        &DESKTOP_LISTS[usize::from(self.accessibility) * 2 + usize::from(push)]
    }
}

pub struct MachineOptions {
    pub edit_ledger: Option<Arc<crate::cloud::edit_ledger::BotEditLedger>>,
    pub default_cwd: std::path::PathBuf,
    pub principal_id: String,
    pub store: Arc<NotificationStore>,
    pub owns_store: bool,
    pub logger: Logger,
    pub omit_host_details: bool,
    /// Shared by every principal so their actions serialize against one screen.
    pub desktop: Option<Arc<DesktopService>>,
}

pub struct Machine {
    edit_ledger: Option<Arc<crate::cloud::edit_ledger::BotEditLedger>>,
    principal_id: String,
    default_cwd: String,
    filesystem: FilesystemService,
    search: SearchService,
    shell: Arc<ShellService>,
    watchers: Arc<WatcherService>,
    store: Arc<NotificationStore>,
    owns_store: bool,
    shell_tracking: Arc<Mutex<HashSet<String>>>,
    subscriptions: Arc<SubscriptionManager>,
    unsubscribe: Mutex<Vec<Box<dyn FnOnce() + Send>>>,
    omit_host_details: bool,
    icons: OnceCell<Value>,
    desktop: Option<Arc<DesktopService>>,
    paths: MachinePathResolver,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn error_text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

impl Machine {
    /// Must run inside a Tokio runtime: shell exits are reported from PTY threads.
    pub fn new(options: MachineOptions) -> Arc<Self> {
        let paths = MachinePathResolver::new(&options.default_cwd);
        let store = options.store;
        let principal_id = options.principal_id;
        let logger = options.logger;
        let shell_tracking: Arc<Mutex<HashSet<String>>> = Arc::default();

        let runtime = tokio::runtime::Handle::current();
        let on_exit: shell::ExitHook = {
            let store = store.clone();
            let tracking = shell_tracking.clone();
            let logger = logger.clone();
            Arc::new(move |info: shell::ShellInfo, output: String| {
                if !lock(&tracking).remove(&info.id) {
                    return;
                }
                let store = store.clone();
                let logger = logger.clone();
                runtime.spawn(async move {
                    let event = shell_exited_event(
                        &json!({ "sessionId": info.id, "shell": info.shell, "cwd": info.cwd, "createdAt": info.created_at }),
                        &ShellExit { exit_code: info.exit_code, signal: info.signal, exited_at: crate::time::iso_now(), output },
                    );
                    if let Err(error) = store.complete(&format!("shell:{}", info.id), event).await {
                        logger.error(json!({ "error": error.0 }), "Shell exit notification failed");
                    }
                });
            })
        };
        let shell = Arc::new(ShellService::new(
            paths.clone(),
            shell::MAX_SHELL_SESSIONS,
            Some(on_exit),
        ));

        let hooks = {
            let (start_store, finish_store, cancel_store) =
                (store.clone(), store.clone(), store.clone());
            let principal = principal_id.clone();
            let logger = logger.clone();
            WatcherHooks {
                on_start: Arc::new(move |info: Value| {
                    let store = start_store.clone();
                    let item = TrackedItem {
                        id: format!("watcher:{}", info["id"].as_str().unwrap_or_default()),
                        principal_id: principal.clone(),
                        kind: RecordKind::Watcher,
                        info,
                    };
                    async move { store.track(item).await.map_err(|error| error.0) }.boxed()
                }),
                on_finish: Arc::new(move |(info, completion)| {
                    let store = finish_store.clone();
                    async move {
                        let id = format!("watcher:{}", info["id"].as_str().unwrap_or_default());
                        store
                            .complete(&id, watcher_completed_event(&info, &completion))
                            .await
                            .map_err(|error| error.0)
                    }
                    .boxed()
                }),
                on_cancel: Arc::new(move |id: String| {
                    let store = cancel_store.clone();
                    async move {
                        store
                            .forget(&format!("watcher:{id}"))
                            .await
                            .map_err(|error| error.0)
                    }
                    .boxed()
                }),
                on_error: Arc::new(move |error: String| {
                    logger.error(json!({ "error": error }), "Watcher notification failed")
                }),
            }
        };
        let watchers = WatcherService::new(
            paths.clone(),
            hooks,
            watchers::MAX_WATCHERS,
            watchers::WATCHER_OUTPUT_DRAIN,
        );

        let subscriptions = SubscriptionManager::new();
        let mut unsubscribe: Vec<Box<dyn FnOnce() + Send>> = Vec::new();
        if let Some(desktop) = &options.desktop {
            let store = store.clone();
            let principal = principal_id.clone();
            let logger = logger.clone();
            let runtime = tokio::runtime::Handle::current();
            unsubscribe.push(Box::new(desktop.lease.on_change(Arc::new(move |change| {
                let event = desktop_control_changed_event(change);
                let (store, principal, logger) = (store.clone(), principal.clone(), logger.clone());
                runtime.spawn(async move {
                    if let Err(error) = store.publish(&principal, event).await {
                        logger.error(json!({ "error": error.0 }), "Desktop notification failed");
                    }
                });
            }))));
        }
        let store_unsubscribe = {
            let subscriptions = subscriptions.clone();
            let principal = principal_id.clone();
            store.on_event(
                &principal_id,
                Arc::new(move |event| subscriptions.publish(&principal, event)),
            )
        };
        unsubscribe.push(Box::new(store_unsubscribe));

        Arc::new(Self {
            edit_ledger: options.edit_ledger,
            principal_id,
            default_cwd: display(&options.default_cwd),
            filesystem: FilesystemService::new(paths.clone()),
            search: SearchService::new(paths.clone()),
            shell,
            watchers,
            store,
            owns_store: options.owns_store,
            shell_tracking,
            subscriptions,
            unsubscribe: Mutex::new(unsubscribe),
            omit_host_details: options.omit_host_details,
            icons: OnceCell::new(),
            desktop: options.desktop,
            paths,
        })
    }

    pub fn subscriptions(&self) -> &Arc<SubscriptionManager> {
        &self.subscriptions
    }

    pub fn shell(&self) -> &ShellService {
        &self.shell
    }

    pub fn watchers(&self) -> &WatcherService {
        &self.watchers
    }

    pub fn principal_id(&self) -> &str {
        &self.principal_id
    }

    /// Resolves the icons that feed `serverInfo`.
    pub async fn prepare_icons(&self) {
        self.icons
            .get_or_init(|| async {
                if self.omit_host_details {
                    crate::icons::machine_icons(None)
                } else {
                    crate::icons::detected_machine_icons().await
                }
            })
            .await;
    }

    /// Re-read per request so a desktop that appears or goes away is noticed.
    async fn desktop_view(&self) -> DesktopView {
        let Some(desktop) = &self.desktop else {
            return DesktopView::default();
        };
        let capabilities = desktop.capabilities().await;
        DesktopView {
            computer_use: capabilities.computer_use,
            accessibility: capabilities.computer_use && capabilities.accessibility,
            hint: capabilities.hint,
        }
    }

    fn instructions(&self, push: bool, desktop: &DesktopView) -> String {
        let template = SERVER_DEFINITION["instructions"]
            .as_str()
            .unwrap_or_default();
        let mut instructions = template
            .replace("${cwd}", &self.default_cwd)
            .replace("${platform}", crate::platform::host::PLATFORM);
        if desktop.computer_use {
            instructions.push_str(desktop_tools::instruction("available"));
        } else if let Some(hint) = desktop.hint.as_deref().filter(|hint| !hint.is_empty()) {
            instructions
                .push_str(&desktop_tools::instruction("unavailable").replace("${hint}", hint));
        }
        if desktop.accessibility {
            instructions.push_str(desktop_tools::instruction("accessibility"));
        }
        if push {
            instructions.push_str(
                SERVER_DEFINITION["pushInstructionsSuffix"]
                    .as_str()
                    .unwrap_or_default(),
            );
        }
        instructions
    }

    fn server_info(&self, push: bool, desktop: &DesktopView) -> ServerConfig {
        let icons = self
            .icons
            .get()
            .cloned()
            .unwrap_or_else(|| crate::icons::machine_icons(None));
        serde_json::from_value(json!({
            "protocolVersion": rmcp::model::ProtocolVersion::LATEST,
            "capabilities": if desktop.computer_use {
                desktop_tools::capabilities()
            } else {
                &SERVER_DEFINITION["capabilities"]
            },
            "serverInfo": { "name": crate::SERVICE_NAME, "version": "0.1.0", "icons": icons },
            "instructions": self.instructions(push, desktop),
        }))
        .expect("valid server info")
    }

    pub async fn close(&self) -> Result<(), String> {
        for unsubscribe in std::mem::take(&mut *lock(&self.unsubscribe)) {
            unsubscribe();
        }
        self.subscriptions.close();
        tokio::join!(self.watchers.close_all(), self.shell.close_all());
        lock(&self.shell_tracking).clear();
        if self.owns_store {
            self.store.close().await?;
        }
        Ok(())
    }

    async fn blocking<T: DeserializeOwned + Send + 'static>(
        &self,
        args: Value,
        operation: impl FnOnce(T) -> Result<Value, String> + Send + 'static,
    ) -> Result<Value, String> {
        let input: T = serde_json::from_value(args).map_err(error_text)?;
        tokio::task::spawn_blocking(move || operation(input))
            .await
            .map_err(error_text)?
    }

    async fn execute(&self, name: &str, args: Value, push: bool) -> Result<Value, String> {
        let result = self.execute_inner(name, args.clone(), push).await?;
        if matches!(name, "write" | "multiEdit" | "mkdir" | "copy" | "delete")
            && let Some(ledger) = &self.edit_ledger
            && let Some(path) = args
                .get(if name == "copy" {
                    "destination"
                } else {
                    "path"
                })
                .and_then(Value::as_str)
        {
            let path = self.paths.resolve(path)?;
            let ledger = ledger.clone();
            let principal = self.principal_id.clone();
            let operation = name.to_string();
            tokio::task::spawn_blocking(move || ledger.record(path, &principal, &operation))
                .await
                .map_err(error_text)?
                .map_err(error_text)?;
        }
        Ok(result)
    }

    async fn execute_inner(&self, name: &str, args: Value, push: bool) -> Result<Value, String> {
        let string = |key: &str| args.get(key).and_then(Value::as_str).map(str::to_string);
        let number = |key: &str| args.get(key).and_then(Value::as_f64);
        match name {
            "read" => {
                let filesystem = self.filesystem.clone();
                self.blocking(args, move |input| filesystem.read(input))
                    .await
            }
            "list" => {
                let filesystem = self.filesystem.clone();
                let path = string("path").unwrap_or_default();
                tokio::task::spawn_blocking(move || filesystem.list(&path))
                    .await
                    .map_err(error_text)?
            }
            "write" => {
                let filesystem = self.filesystem.clone();
                self.blocking(args, move |input| filesystem.write(input))
                    .await
            }
            "multiEdit" => {
                let filesystem = self.filesystem.clone();
                let path = string("path").unwrap_or_default();
                let edits = args.get("edits").cloned().unwrap_or_default();
                self.blocking(edits, move |edits| filesystem.multi_edit(&path, edits))
                    .await
            }
            "mkdir" | "delete" => {
                let filesystem = self.filesystem.clone();
                let path = string("path").unwrap_or_default();
                let delete = name == "delete";
                tokio::task::spawn_blocking(move || {
                    if delete {
                        filesystem.delete(&path)
                    } else {
                        filesystem.mkdir(&path)
                    }
                })
                .await
                .map_err(error_text)?
            }
            "copy" => {
                let filesystem = self.filesystem.clone();
                self.blocking(args, move |input| filesystem.copy(input))
                    .await
            }
            "glob" => {
                let search = self.search.clone();
                self.blocking(args, move |input| search.glob(input)).await
            }
            "grepSearch" => {
                let search = self.search.clone();
                self.blocking(args, move |input| search.grep(input)).await
            }
            "createShellSession" => {
                let env = args.get("env").and_then(Value::as_object).map(|env| {
                    env.iter()
                        .map(|(key, value)| {
                            (key.clone(), value.as_str().unwrap_or_default().to_string())
                        })
                        .collect::<IndexMap<_, _>>()
                });
                let options = shell::CreateOptions {
                    cwd: string("cwd"),
                    shell: string("shell"),
                    args: args.get("args").and_then(Value::as_array).map(|items| {
                        items
                            .iter()
                            .map(|item| item.as_str().unwrap_or_default().to_string())
                            .collect()
                    }),
                    cols: number("cols"),
                    rows: number("rows"),
                    env,
                };
                let notify =
                    push && args.get("notifyOnExit").and_then(Value::as_bool) == Some(true);
                if !notify {
                    return self.shell.create(options, None).map(|info| info.to_json());
                }
                let tracking = self.shell_tracking.clone();
                let cancel_tracking = self.shell_tracking.clone();
                let info = self
                    .shell
                    .create_tracked(
                        options,
                        |reservation| async move {
                            self.store
                                .track(TrackedItem {
                                    id: format!("shell:{}", reservation.id),
                                    principal_id: self.principal_id.clone(),
                                    kind: RecordKind::Shell,
                                    info: json!({
                                        "sessionId": reservation.id,
                                        "shell": reservation.shell,
                                        "cwd": reservation.cwd,
                                        "createdAt": reservation.created_at,
                                    }),
                                })
                                .await
                                .map_err(|error| error.0)?;
                            lock(&tracking).insert(reservation.id);
                            Ok(())
                        },
                        |id| async move {
                            lock(&cancel_tracking).remove(&id);
                            let _ = self.store.forget(&format!("shell:{id}")).await;
                        },
                    )
                    .await?;
                Ok(info.to_json())
            }
            "writeShellSession" => {
                self.shell.write(
                    &string("id").unwrap_or_default(),
                    &string("data").unwrap_or_default(),
                )?;
                Ok(Value::Null)
            }
            "readShellSession" => {
                self.shell
                    .read(shell::ReadOptions {
                        id: string("id").unwrap_or_default(),
                        cursor: number("cursor"),
                        wait_ms: number("waitMs"),
                    })
                    .await
            }
            "resizeShellSession" => {
                self.shell.resize(
                    &string("id").unwrap_or_default(),
                    number("cols").unwrap_or(0.0),
                    number("rows").unwrap_or(0.0),
                )?;
                Ok(Value::Null)
            }
            "closeShellSession" => {
                let id = string("id").unwrap_or_default();
                self.shell.close(&id)?;
                lock(&self.shell_tracking).remove(&id);
                self.store
                    .forget(&format!("shell:{id}"))
                    .await
                    .map_err(|error| error.0)?;
                Ok(Value::Null)
            }
            "listShellSessions" => Ok(Value::Array(
                self.shell
                    .list()
                    .iter()
                    .map(shell::ShellInfo::to_json)
                    .collect(),
            )),
            "createWatcher" => {
                let env = args.get("env").and_then(Value::as_object).map(|env| {
                    env.iter()
                        .map(|(key, value)| {
                            (key.clone(), value.as_str().unwrap_or_default().to_string())
                        })
                        .collect::<IndexMap<_, _>>()
                });
                self.watchers
                    .create(watchers::CreateOptions {
                        command: string("command").unwrap_or_default(),
                        title: string("title").unwrap_or_default(),
                        timeout_ms: number("timeoutMs").unwrap_or(0.0),
                        cwd: string("cwd"),
                        env,
                    })
                    .await
            }
            "listWatchers" => {
                let mut watchers = self.watchers.list();
                for record in self.store.records(&self.principal_id).await {
                    let (RecordKind::Watcher, Some(event)) = (record.item.kind, &record.event)
                    else {
                        continue;
                    };
                    let Value::Object(mut info) = record.item.info.clone() else {
                        continue;
                    };
                    let watcher_id = info.get("watcherId").cloned().unwrap_or(Value::Null);
                    info.insert("id".into(), watcher_id);
                    let lost = event.get("type").and_then(Value::as_str) == Some("watcher.lost");
                    info.insert(
                        "status".into(),
                        json!(if lost { "lost" } else { "completed" }),
                    );
                    if let Some(outcome) = event.get("data").and_then(|data| data.get("outcome")) {
                        info.insert("outcome".into(), outcome.clone());
                    } else {
                        info.shift_remove("outcome");
                    }
                    watchers.push(Value::Object(info));
                }
                Ok(Value::Array(watchers))
            }
            "cancelWatcher" => {
                let id = string("id").unwrap_or_default();
                let record_id = format!("watcher:{id}");
                if self.watchers.contains(&id) {
                    self.watchers.cancel(&id).await?;
                } else if self
                    .store
                    .records(&self.principal_id)
                    .await
                    .iter()
                    .any(|record| record.item.id == record_id)
                {
                    self.store
                        .forget(&record_id)
                        .await
                        .map_err(|error| error.0)?;
                } else {
                    return Err(format!("Unknown watcher: {id}"));
                }
                Ok(Value::Null)
            }
            _ => Err(format!("Tool {name} not found")),
        }
    }
}

fn tool_result(text: String, is_error: bool) -> CallToolResponse {
    let mut value =
        json!({ "content": [{ "type": "text", "text": text }], "resultType": "complete" });
    if is_error {
        value["isError"] = json!(true);
    }
    let result: CallToolResult = serde_json::from_value(value).expect("valid tool result");
    result.into()
}

fn request_has_push(context: &RequestContext<RoleServer>) -> bool {
    has_push_capability(Some(&context.meta.0))
}

fn params_error(method: &str, issues: String) -> McpError {
    McpError::new(
        ErrorCode::INVALID_PARAMS,
        format!("Invalid params for {method}: {issues}"),
        None,
    )
}

#[derive(Clone)]
pub struct MachineHandler {
    machine: Arc<Machine>,
}

impl MachineHandler {
    pub fn new(machine: Arc<Machine>) -> Self {
        Self { machine }
    }
}

impl ServerHandler for MachineHandler {
    fn get_info(&self) -> ServerConfig {
        self.machine.server_info(false, &DesktopView::default())
    }

    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, McpError> {
        context.peer.set_peer_info(request.clone());
        let desktop = self.machine.desktop_view().await;
        let mut result = self.negotiate_initialize(&request)?;
        result.instructions = Some(
            self.machine
                .instructions(request_has_push(&context), &desktop),
        );
        if desktop.computer_use {
            result.capabilities = serde_json::from_value(desktop_tools::capabilities().clone())
                .expect("valid desktop capabilities");
        }
        Ok(result)
    }

    async fn discover(
        &self,
        context: RequestContext<RoleServer>,
    ) -> Result<DiscoverResult, McpError> {
        let desktop = self.machine.desktop_view().await;
        Ok(DiscoverResult::from_server_info(
            self.supported_protocol_versions().into_owned(),
            self.machine
                .server_info(request_has_push(&context), &desktop),
        ))
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let push = request_has_push(&context);
        let desktop = self.machine.desktop_view().await;
        Ok(if desktop.computer_use {
            list_result(desktop.tools(push))
        } else if push {
            PUSH_LIST.clone()
        } else {
            LOCAL_LIST.clone()
        })
    }

    async fn list_resources(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, McpError> {
        if !self.machine.desktop_view().await.computer_use {
            return Err(method_not_found());
        }
        Ok(serde_json::from_value(
            json!({ "resources": desktop_tools::resources(), "resultType": "complete" }),
        )
        .expect("valid resource list"))
    }

    async fn list_resource_templates(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListResourceTemplatesResult, McpError> {
        if !self.machine.desktop_view().await.computer_use {
            return Err(method_not_found());
        }
        Ok(
            serde_json::from_value(json!({ "resourceTemplates": [], "resultType": "complete" }))
                .expect("valid resource template list"),
        )
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, McpError> {
        let desktop = match &self.machine.desktop {
            Some(desktop) if self.machine.desktop_view().await.computer_use => desktop,
            _ => return Err(method_not_found()),
        };
        if request.uri != desktop_tools::DESKTOP_SCREEN_RESOURCE_URI {
            return Err(McpError::resource_not_found(
                format!("Resource not found: {}", request.uri),
                Some(json!({ "uri": request.uri })),
            ));
        }
        let mut contents = desktop_tools::read_screen(desktop)
            .await
            .map_err(|error| McpError::internal_error(error, None))?;
        contents["resultType"] = json!("complete");
        let result: ReadResourceResult =
            serde_json::from_value(contents).expect("valid resource contents");
        Ok(result.into())
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let push = request_has_push(&context);
        let desktop = self.machine.desktop_view().await;
        let tools = desktop.tools(push);
        let name = request.name.to_string();
        let Some(tool) = tools.iter().find(|tool| tool["name"] == name.as_str()) else {
            return Err(McpError::new(
                ErrorCode::INVALID_PARAMS,
                format!("Tool {name} not found"),
                None,
            ));
        };
        let args = Value::Object(request.arguments.unwrap_or_default());
        let args = match crate::schema::validate(&tool["inputSchema"], &args) {
            Ok(args) => args,
            Err(issues) => {
                return Ok(tool_result(
                    format!("Input validation error: Invalid arguments for tool {name}: {issues}"),
                    true,
                ));
            }
        };
        if desktop.computer_use
            && let Some(service) = &self.machine.desktop
        {
            let paths = &self.machine.paths;
            let resolve = |path: &str| paths.resolve(path).map(|path| display(&path));
            if let Some(mut result) =
                desktop_tools::call(service, &name, &args, desktop.accessibility, resolve).await
            {
                result["resultType"] = json!("complete");
                let result: CallToolResult =
                    serde_json::from_value(result).expect("valid desktop tool result");
                return Ok(result.into());
            }
        }
        Ok(match self.machine.execute(&name, args, push).await {
            Ok(Value::Null) => tool_result(json!({ "ok": true }).to_string(), false),
            Ok(value) => tool_result(value.to_string(), false),
            Err(message) => tool_result(format!("Error: {message}"), true),
        })
    }

    async fn on_custom_request(
        &self,
        request: CustomRequest,
        context: RequestContext<RoleServer>,
    ) -> Result<CustomResult, McpError> {
        let method = request.method.as_str();
        if method != GET_METHOD && method != ACK_METHOD {
            return Err(method_not_found());
        }
        let params = request.params.unwrap_or_else(|| Value::Object(Map::new()));
        let schema = if method == GET_METHOD {
            json!({
                "type": "object",
                "additionalProperties": true,
                "properties": { "limit": { "type": "integer", "exclusiveMinimum": 0, "maximum": MAX_SAFE_INTEGER } },
            })
        } else {
            json!({
                "type": "object",
                "additionalProperties": true,
                "properties": { "eventIds": { "type": "array", "minItems": 1, "items": { "type": "string", "minLength": 1 } } },
                "required": ["eventIds"],
            })
        };
        let params =
            validate_params(&schema, &params).map_err(|issues| params_error(method, issues))?;
        if !request_has_push(&context) {
            return Err(McpError::new(
                ErrorCode(MISSING_CAPABILITY_CODE),
                missing_capability_message(),
                Some(missing_capability_data()),
            ));
        }
        let machine = &self.machine;
        let mut result = if method == GET_METHOD {
            let limit = params.get("limit").and_then(Value::as_f64);
            machine
                .store
                .pending(&machine.principal_id, limit)
                .await
                .map_err(|error| McpError::internal_error(error.0, None))?
        } else {
            let event_ids: Vec<String> = params["eventIds"]
                .as_array()
                .map(|ids| {
                    ids.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            machine
                .store
                .acknowledge(&machine.principal_id, &event_ids)
                .await
                .map_err(|error| McpError::internal_error(error.0, None))?;
            json!({})
        };
        if context.meta.contains_key(PROTOCOL_VERSION_META_KEY) {
            result["resultType"] = json!("complete");
        }
        Ok(CustomResult::new(result))
    }
}

/// `record & object` params: unknown keys are kept, declared ones validated.
fn validate_params(schema: &Value, params: &Value) -> Result<Value, String> {
    let Value::Object(object) = params else {
        let kind = match params {
            Value::Null => "null",
            Value::Array(_) => "array",
            Value::String(_) => "string",
            Value::Number(_) => "number",
            Value::Bool(_) => "boolean",
            Value::Object(_) => "object",
        };
        return Err(format!("Invalid input: expected record, received {kind}"));
    };
    let mut declared = schema.clone();
    if let Some(declared) = declared.as_object_mut() {
        declared.remove("additionalProperties");
    }
    crate::schema::validate(&declared, params)?;
    Ok(Value::Object(object.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input_schema<'a>(tools: &'a [Value], name: &str) -> &'a Value {
        &tools
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap_or_else(|| panic!("{name} is defined"))["inputSchema"]
    }

    #[test]
    fn rejects_text_inputs_too_large_to_send_back_to_a_model() {
        for tools in [&*LOCAL_TOOLS, &*PUSH_TOOLS] {
            let write = input_schema(tools, "writeShellSession");
            let data = |len: usize| json!({ "id": "00000000-0000-0000-0000-000000000000", "data": "a".repeat(len) });
            assert!(crate::schema::validate(write, &data(65_536)).is_ok());
            assert!(
                crate::schema::validate(write, &data(65_537))
                    .unwrap_err()
                    .contains("Too big")
            );
            let file = input_schema(tools, "write");
            let content = json!({ "path": "/tmp/a", "content": "a".repeat(262_145) });
            assert!(crate::schema::validate(file, &content).is_err());
        }
    }
}

#[cfg(test)]
mod inspector_tests {
    use super::*;
    #[tokio::test]
    async fn attributes_successful_mcp_edits_across_principals() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = Arc::new(crate::cloud::edit_ledger::BotEditLedger::open(dir.path()).unwrap());
        let store = Arc::new(NotificationStore::new(
            None,
            crate::logger::Logger::silent(),
        ));
        let make = |principal: &str| {
            Machine::new(MachineOptions {
                default_cwd: dir.path().into(),
                principal_id: principal.into(),
                store: store.clone(),
                owns_store: false,
                logger: crate::logger::Logger::silent(),
                omit_host_details: false,
                desktop: None,
                edit_ledger: Some(ledger.clone()),
            })
        };
        let one = make("one");
        let two = make("two");
        one.execute("write", json!({"path":"a", "content":"hello"}), false)
            .await
            .unwrap();
        assert_eq!(
            ledger
                .lookup(&dir.path().join("a"), false)
                .unwrap()
                .principal_id,
            "one"
        );
        two.execute(
            "multiEdit",
            json!({"path":"a", "edits":[{"oldString":"hello", "newString":"world"}]}),
            false,
        )
        .await
        .unwrap();
        assert_eq!(
            ledger
                .lookup(&dir.path().join("a"), false)
                .unwrap()
                .principal_id,
            "two"
        );
        for (operation, args, path) in [
            ("mkdir", json!({"path":"folder"}), "folder"),
            (
                "copy",
                json!({"source":"a", "destination":"folder/b"}),
                "folder/b",
            ),
            ("delete", json!({"path":"a"}), "a"),
        ] {
            one.execute(operation, args, false).await.unwrap();
            assert_eq!(
                ledger
                    .lookup(&dir.path().join(path), false)
                    .unwrap()
                    .operation,
                operation
            );
        }
        assert!(
            one.execute("multiEdit", json!({"path":"missing", "edits":[]}), false)
                .await
                .is_err()
        );
        assert!(ledger.lookup(&dir.path().join("missing"), false).is_none());
        one.close().await.unwrap();
        two.close().await.unwrap();
        store.close().await.unwrap();
    }
}

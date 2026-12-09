//! Routes authenticated proxy requests to one Machine per principal. All
//! principals share the notification store; subscriptions stay isolated by
//! principal ID.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::Request;
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};

use super::auth::Authenticator;
use crate::desktop::service::DesktopService;
use crate::logger::Logger;
use crate::mcp::{Machine, MachineOptions};
use crate::notifications::NotificationStore;
use crate::server::MachineEndpoint;

pub struct PrincipalRouterOptions {
    pub data_dir: PathBuf,
    pub authenticator: Authenticator,
    pub default_cwd: PathBuf,
    pub store: Arc<NotificationStore>,
    pub logger: Logger,
    pub omit_host_details: bool,
    pub desktop: Option<Arc<DesktopService>>,
}

#[cfg(test)]
pub(super) async fn test_router(directory: &std::path::Path) -> PrincipalRouter {
    PrincipalRouter::new(PrincipalRouterOptions {
        data_dir: directory.join("data"),
        default_cwd: directory.to_path_buf(),
        authenticator: Authenticator::test_authenticator().await,
        store: Arc::new(NotificationStore::new(None, Logger::silent())),
        logger: Logger::silent(),
        omit_host_details: false,
        desktop: None,
    })
    .unwrap()
}

pub struct PrincipalRouter {
    pub(super) edit_ledger: Arc<super::edit_ledger::BotEditLedger>,
    pub(super) metrics: Arc<super::metrics::Metrics>,
    options: PrincipalRouterOptions,
    principals: Mutex<HashMap<String, MachineEndpoint>>,
    closed: AtomicBool,
}

fn text_response(status: StatusCode, body: &'static str) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "text/plain;charset=UTF-8")],
        body,
    )
        .into_response()
}

impl PrincipalRouter {
    pub fn new(options: PrincipalRouterOptions) -> Result<Self, String> {
        let edit_ledger = Arc::new(
            super::edit_ledger::BotEditLedger::open(&options.data_dir, options.logger.clone())
                .map_err(|e| e.to_string())?,
        );
        edit_ledger.spawn_persister();
        let metrics = super::metrics::Metrics::start(
            &options.data_dir,
            &options.default_cwd,
            options.logger.clone(),
        )
        .map_err(|e| e.to_string())?;
        Ok(Self {
            edit_ledger,
            metrics,
            options,
            principals: Mutex::default(),
            closed: AtomicBool::new(false),
        })
    }

    pub(super) fn workspace(&self) -> &std::path::Path {
        &self.options.default_cwd
    }

    pub(super) fn machines(&self) -> Vec<(String, Arc<Machine>)> {
        self.principals
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(id, endpoint)| (id.clone(), endpoint.machine().clone()))
            .collect()
    }

    fn unavailable() -> Response {
        text_response(StatusCode::SERVICE_UNAVAILABLE, "Service unavailable")
    }

    pub async fn fetch(&self, request: Request<Body>) -> Response {
        if self.closed.load(Ordering::SeqCst) {
            return Self::unavailable();
        }
        if request.uri().path().starts_with("/internal/cloud/") {
            if self
                .options
                .authenticator
                .authenticate_inspector(request.headers())
                .await
                .is_none()
            {
                return (
                    StatusCode::UNAUTHORIZED,
                    [(header::WWW_AUTHENTICATE, "Bearer scope=\"machine:inspect\"")],
                    "Unauthorized",
                )
                    .into_response();
            }
            if self.closed.load(Ordering::SeqCst) {
                return Self::unavailable();
            }
            return super::inspector::fetch(self, request).await;
        }
        let Some(principal_id) = self
            .options
            .authenticator
            .authenticate(request.headers())
            .await
        else {
            let mut response = text_response(StatusCode::UNAUTHORIZED, "Unauthorized");
            if let Ok(challenge) = self.options.authenticator.challenge().parse() {
                response
                    .headers_mut()
                    .insert(header::WWW_AUTHENTICATE, challenge);
            }
            return response;
        };
        let endpoint = {
            let mut principals = self
                .principals
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if self.closed.load(Ordering::SeqCst) {
                return Self::unavailable();
            }
            principals
                .entry(principal_id.clone())
                .or_insert_with(|| {
                    MachineEndpoint::new(Machine::new(MachineOptions {
                        edit_ledger: Some(self.edit_ledger.clone()),
                        default_cwd: self.options.default_cwd.clone(),
                        principal_id,
                        store: self.options.store.clone(),
                        owns_store: false,
                        logger: self.options.logger.clone(),
                        omit_host_details: self.options.omit_host_details,
                        desktop: self.options.desktop.clone(),
                    }))
                })
                .clone()
        };
        endpoint.handle(request).await
    }

    pub async fn close(&self) -> Result<(), String> {
        let endpoints: Vec<MachineEndpoint> = {
            let mut principals = self
                .principals
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if self.closed.swap(true, Ordering::SeqCst) {
                return Ok(());
            }
            principals.drain().map(|(_, endpoint)| endpoint).collect()
        };
        let results =
            futures::future::join_all(endpoints.iter().map(|endpoint| endpoint.machine().close()))
                .await;
        self.edit_ledger.close().await;
        self.metrics.close().await?;
        if results.iter().any(Result::is_err) {
            return Err("Failed to close principal modules".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn request(path: &str, scope: &str, principal: &str) -> Request<Body> {
        Request::builder()
            .uri(path)
            .header(
                "authorization",
                format!("Bearer {}", Authenticator::test_token(scope, principal)),
            )
            .body(Body::empty())
            .unwrap()
    }

    #[tokio::test]
    async fn separates_scopes_without_creating_inspector_principals() {
        let dir = tempfile::tempdir().unwrap();
        let router = test_router(dir.path()).await;
        assert_eq!(
            router
                .fetch(request("/internal/cloud/fs/list", "mcp:use", "bot"))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            router
                .fetch(request("/mcp", "machine:inspect", "human"))
                .await
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            router
                .fetch(request(
                    "/internal/cloud/fs/list",
                    "machine:inspect",
                    "human"
                ))
                .await
                .status(),
            StatusCode::OK
        );
        assert!(router.machines().is_empty());
        router.close().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn aggregates_principals_and_reads_exited_shells() {
        let dir = tempfile::tempdir().unwrap();
        let router = test_router(dir.path()).await;
        for principal in ["one", "two"] {
            router.fetch(request("/mcp", "mcp:use", principal)).await;
        }
        assert_eq!(router.machines().len(), 2);
        let second = router
            .machines()
            .into_iter()
            .find(|(id, _)| id == "two")
            .unwrap()
            .1;
        second
            .shell()
            .create(
                crate::shell::CreateOptions {
                    shell: Some("/bin/sh".into()),
                    args: Some(vec!["-c".into(), "printf second".into()]),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        let machine = router
            .machines()
            .into_iter()
            .find(|(id, _)| id == "one")
            .unwrap()
            .1;
        let shell = machine
            .shell()
            .create(
                crate::shell::CreateOptions {
                    shell: Some("/bin/sh".into()),
                    args: Some(vec!["-c".into(), "printf hello".into()]),
                    ..Default::default()
                },
                None,
            )
            .unwrap();
        let path = format!("/internal/cloud/terminals/one/{}/output", shell.id);
        let mut output = json!(null);
        for _ in 0..100 {
            let response = router
                .fetch(request(&path, "machine:inspect", "human"))
                .await;
            output = serde_json::from_slice(
                &axum::body::to_bytes(response.into_body(), 2 * 1024 * 1024)
                    .await
                    .unwrap(),
            )
            .unwrap();
            if output["running"] == false {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(output["output"], "hello");
        assert_eq!(output["exitCode"], 0);
        let response = router
            .fetch(request(
                "/internal/cloud/terminals",
                "machine:inspect",
                "human",
            ))
            .await;
        let listed: serde_json::Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 65536)
                .await
                .unwrap(),
        )
        .unwrap();
        let terminals = listed["terminals"].as_array().unwrap();
        assert_eq!(terminals.len(), 2);
        for principal in ["one", "two"] {
            assert!(
                terminals
                    .iter()
                    .any(|entry| entry["principalId"] == principal)
            );
        }
        let mut mutation = request(&path, "machine:inspect", "human");
        *mutation.method_mut() = axum::http::Method::POST;
        assert_eq!(router.fetch(mutation).await.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            router
                .fetch(request(
                    "/internal/cloud/terminals/missing/id/output",
                    "machine:inspect",
                    "human"
                ))
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
        router.close().await.unwrap();
    }
}

//! Authenticated Cloud filesystem and terminal inspection. No MCP state is created here.
use super::principal_router::PrincipalRouter;
use crate::paths::{MachinePathResolver, display};
use axum::{
    Json,
    body::{Body, to_bytes},
    extract::Request,
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tokio::io::AsyncReadExt;

const MAX_BYTES: usize = 50 * 1024 * 1024;
type Result<T> = std::result::Result<T, Error>;
pub(super) struct Error(StatusCode, String, Option<&'static str>);
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        let status = match error.kind() {
            std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
            std::io::ErrorKind::AlreadyExists => StatusCode::CONFLICT,
            std::io::ErrorKind::PermissionDenied => StatusCode::FORBIDDEN,
            std::io::ErrorKind::DirectoryNotEmpty | std::io::ErrorKind::InvalidInput => {
                StatusCode::BAD_REQUEST
            }
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        };
        Self(status, error.to_string(), None)
    }
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let mut value = json!({"error": self.1});
        if let Some(code) = self.2 {
            value["code"] = json!(code);
        }
        (self.0, Json(value)).into_response()
    }
}
fn bad(message: impl Into<String>) -> Error {
    Error(StatusCode::BAD_REQUEST, message.into(), None)
}
fn resolve(paths: &MachinePathResolver, path: Option<&str>) -> Result<PathBuf> {
    paths
        .resolve(
            path.filter(|s| !s.is_empty())
                .ok_or_else(|| bad("Missing path"))?,
        )
        .map_err(bad)
}
fn boolean(value: Option<&String>, default: bool) -> Result<bool> {
    match value.map(String::as_str) {
        None => Ok(default),
        Some("true") => Ok(true),
        Some("false") => Ok(false),
        _ => Err(bad("Expected true or false")),
    }
}
fn integer<T: std::str::FromStr>(query: &HashMap<String, String>, name: &str) -> Result<Option<T>> {
    query
        .get(name)
        .map(|value| value.parse().map_err(|_| bad(format!("Invalid {name}"))))
        .transpose()
}
fn name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
fn modified(meta: &std::fs::Metadata) -> Option<String> {
    meta.modified().ok().map(crate::time::iso_from_system_time)
}
async fn exists(path: &Path) -> Result<bool> {
    match tokio::fs::symlink_metadata(path).await {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}
async fn parent(path: &Path) -> Result<()> {
    tokio::fs::create_dir_all(path.parent().ok_or_else(|| bad("Missing parent"))?).await?;
    Ok(())
}
fn conflict() -> Error {
    Error(StatusCode::CONFLICT, "Target exists".into(), None)
}

fn decode_segment(segment: &str) -> Result<String> {
    let mut decoded = Vec::new();
    let mut bytes = segment.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let mut hex = || {
                bytes
                    .next()
                    .and_then(|b| char::from(b).to_digit(16))
                    .ok_or_else(|| bad("Invalid path encoding"))
            };
            decoded.push((hex()? * 16 + hex()?) as u8);
        } else {
            decoded.push(byte);
        }
    }
    String::from_utf8(decoded).map_err(|_| bad("Invalid path encoding"))
}

pub(super) async fn fetch(router: &PrincipalRouter, request: Request<Body>) -> Response {
    match dispatch(router, request).await {
        Ok(response) => response,
        Err(error) => error.into_response(),
    }
}

async fn dispatch(router: &PrincipalRouter, request: Request<Body>) -> Result<Response> {
    let route = request.uri().path().to_string();
    let method = request.method().clone();
    let query: HashMap<String, String> =
        url::form_urlencoded::parse(request.uri().query().unwrap_or("").as_bytes())
            .into_owned()
            .collect();
    let paths = MachinePathResolver::new(router.workspace());
    let path = || resolve(&paths, query.get("path").map(String::as_str));
    match (method, route.as_str()) {
        (Method::GET, "/internal/cloud/fs/list") => {
            let path = paths
                .resolve(
                    query
                        .get("path")
                        .filter(|p| !p.is_empty())
                        .map_or(".", String::as_str),
                )
                .map_err(bad)?;
            let mut directory = tokio::fs::read_dir(&path).await?;
            let mut entries = Vec::new();
            while let Some(entry) = directory.next_entry().await? {
                let meta = tokio::fs::symlink_metadata(entry.path()).await?;
                let kind = if meta.is_symlink() {
                    "symlink"
                } else if meta.is_dir() {
                    "directory"
                } else {
                    "file"
                };
                let edit = router.edit_ledger.lookup(&entry.path(), meta.is_dir()).map(|edit| json!({"principalId": edit.principal_id, "editedAt": edit.edited_at, "operation": edit.operation}));
                entries.push(json!({"name": entry.file_name().to_string_lossy(), "path": display(&entry.path()), "type": kind, "size": meta.len(), "modifiedAt": modified(&meta), "lastBotEdit": edit}));
            }
            entries.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
            Ok(Json(json!({"path": display(&path), "workspacePath": display(router.workspace()), "parentPath": path.parent().map(display), "entries": entries})).into_response())
        }
        (Method::GET, "/internal/cloud/fs/read") => {
            let path = path()?;
            let meta = tokio::fs::metadata(&path).await?;
            if meta.is_dir() {
                return Err(Error(
                    StatusCode::BAD_REQUEST,
                    "Path is a directory".into(),
                    Some("is_directory"),
                ));
            }
            if !meta.is_file() {
                return Err(bad("Path is not a regular file"));
            }
            let file = tokio::fs::File::open(&path).await?;
            let meta = file.metadata().await?;
            if meta.is_dir() {
                return Err(Error(
                    StatusCode::BAD_REQUEST,
                    "Path is a directory".into(),
                    Some("is_directory"),
                ));
            }
            if !meta.is_file() {
                return Err(bad("Path is not a regular file"));
            }
            if meta.len() > MAX_BYTES as u64 {
                return Err(Error(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "File exceeds 50 MiB".into(),
                    None,
                ));
            }
            let stream =
                futures::stream::try_unfold(file.take(meta.len()), |mut file| async move {
                    let mut chunk = vec![0; 64 * 1024];
                    let count = file.read(&mut chunk).await?;
                    chunk.truncate(count);
                    Ok::<_, std::io::Error>(
                        (count != 0).then_some((bytes::Bytes::from(chunk), file)),
                    )
                });
            let mut response = Body::from_stream(stream).into_response();
            let headers = response.headers_mut();
            headers.insert("content-type", mime(&path).parse().unwrap());
            headers.insert("content-length", meta.len().into());
            headers.insert("x-file-size", meta.len().into());
            // Header values cannot contain newlines or non-ASCII filenames.
            let filename: String = name(&path)
                .chars()
                .map(|c| {
                    if c.is_ascii_graphic() || c == ' ' {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            headers.insert(
                "x-file-name",
                filename.parse().map_err(|_| bad("Invalid filename"))?,
            );
            headers.insert("x-content-type-options", "nosniff".parse().unwrap());
            Ok(response)
        }
        (Method::POST, "/internal/cloud/fs/write") => {
            let path = path()?;
            let overwrite = boolean(query.get("overwrite"), true)?;
            let bytes = to_bytes(request.into_body(), MAX_BYTES)
                .await
                .map_err(|_| {
                    Error(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "Body exceeds 50 MiB".into(),
                        None,
                    )
                })?;
            parent(&path).await?;
            let temp = path
                .parent()
                .unwrap()
                .join(format!(".inspector-{}.tmp", uuid::Uuid::new_v4()));
            let result: Result<()> = async {
                use tokio::io::AsyncWriteExt;
                let mut file = tokio::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&temp)
                    .await?;
                file.write_all(&bytes).await?;
                file.sync_all().await?;
                drop(file);
                if overwrite {
                    tokio::fs::rename(&temp, &path).await?;
                } else {
                    tokio::fs::hard_link(&temp, &path).await?;
                }
                Ok(())
            }
            .await;
            let _ = tokio::fs::remove_file(&temp).await;
            result?;
            let meta = tokio::fs::metadata(&path).await?;
            Ok(Json(json!({"path": display(&path), "name": name(&path), "size": meta.len(), "modifiedAt": modified(&meta)})).into_response())
        }
        (Method::POST, "/internal/cloud/fs/mkdir" | "/internal/cloud/fs/move") => {
            let bytes = to_bytes(request.into_body(), 64 * 1024)
                .await
                .map_err(|_| bad("Body too large"))?;
            let body: Value = serde_json::from_slice(&bytes).map_err(|_| bad("Invalid JSON"))?;
            if route.ends_with("/mkdir") {
                let path = resolve(&paths, body["path"].as_str())?;
                tokio::fs::create_dir_all(&path).await?;
                let meta = tokio::fs::metadata(&path).await?;
                Ok((StatusCode::CREATED, Json(json!({"path": display(&path), "name": name(&path), "modifiedAt": modified(&meta)}))).into_response())
            } else {
                let from = resolve(&paths, body["from"].as_str())?;
                let to = resolve(&paths, body["to"].as_str())?;
                let overwrite = match body.get("overwrite") {
                    None => false,
                    Some(v) => v.as_bool().ok_or_else(|| bad("Invalid overwrite"))?,
                };
                if !overwrite && exists(&to).await? {
                    return Err(conflict());
                }
                parent(&to).await?;
                let source = from.clone();
                let target = to.clone();
                tokio::task::spawn_blocking(move || {
                    crate::platform::inspector::move_path(&source, &target, overwrite)
                })
                .await
                .map_err(|e| bad(e.to_string()))??;
                Ok(Json(json!({"path": display(&to), "name": name(&to)})).into_response())
            }
        }
        (Method::DELETE, "/internal/cloud/fs") => {
            let path = path()?;
            let recursive = boolean(query.get("recursive"), false)?;
            let meta = tokio::fs::symlink_metadata(&path).await?;
            let canonical = if meta.is_symlink() {
                path.clone()
            } else {
                tokio::fs::canonicalize(&path).await?
            };
            let workspace = tokio::fs::canonicalize(router.workspace()).await?;
            if path.parent().is_none()
                || path == crate::paths::normalize(router.workspace())
                || canonical.parent().is_none()
                || canonical == workspace
            {
                return Err(bad("Cannot delete root or workspace"));
            }
            if meta.is_dir() {
                if recursive {
                    tokio::fs::remove_dir_all(&path).await?;
                } else {
                    tokio::fs::remove_dir(&path).await?;
                }
            } else {
                let target = path.clone();
                tokio::task::spawn_blocking(move || {
                    crate::platform::fs::remove_file_or_link(&target, &meta)
                })
                .await
                .map_err(|e| Error(StatusCode::INTERNAL_SERVER_ERROR, e.to_string(), None))??;
            }
            Ok(Json(json!({"deleted": true, "path": display(&path)})).into_response())
        }
        (Method::GET, "/internal/cloud/metrics") => {
            let window = query.get("window").map_or("1h", String::as_str);
            let hours = match window {
                "1h" => 1,
                "6h" => 6,
                "12h" => 12,
                _ => return Err(bad("Invalid window")),
            };
            Ok(Json(router.metrics.snapshot(window, hours)).into_response())
        }
        (Method::GET, "/internal/cloud/terminals") => {
            let mut terminals = Vec::new();
            for (principal, machine) in router.machines() {
                for info in machine.shell().list() {
                    terminals.push(json!({"id": info.id, "principalId": principal, "kind": "shell", "title": null, "shell": info.shell, "command": null, "cwd": info.cwd, "pid": info.pid, "running": info.running, "exitCode": info.exit_code, "signal": info.signal, "createdAt": info.created_at}));
                }
                for mut entry in machine.watchers().list_inspector_entries() {
                    entry["principalId"] = json!(principal);
                    terminals.push(entry);
                }
            }
            Ok(Json(json!({"terminals": terminals})).into_response())
        }
        (Method::GET, _) if route.starts_with("/internal/cloud/terminals/") => {
            let parts: Vec<_> = route
                .trim_start_matches("/internal/cloud/terminals/")
                .split('/')
                .collect();
            if parts.len() != 3 || parts[2] != "output" {
                return Err(Error(StatusCode::NOT_FOUND, "Not found".into(), None));
            }
            let cursor = integer::<usize>(&query, "cursor")?;
            let wait = integer::<u64>(&query, "waitMs")?;
            let principal_id = decode_segment(parts[0])?;
            let session_id = decode_segment(parts[1])?;
            let machine = router
                .machines()
                .into_iter()
                .find(|(principal, _)| principal == &principal_id)
                .map(|(_, machine)| machine)
                .ok_or_else(|| Error(StatusCode::NOT_FOUND, "Unknown principal".into(), None))?;
            let id = session_id.as_str();
            let output = if machine.shell().list().iter().any(|info| info.id == id) {
                machine.shell().read_output(id, cursor, wait).await
            } else if machine
                .watchers()
                .list_inspector_entries()
                .iter()
                .any(|info| info["id"] == id)
            {
                machine.watchers().read_output(id, cursor, wait).await
            } else {
                return Err(Error(StatusCode::NOT_FOUND, "Unknown session".into(), None));
            };
            Ok(Json(output.map_err(bad)?).into_response())
        }
        _ => Err(Error(StatusCode::NOT_FOUND, "Not found".into(), None)),
    }
}

fn mime(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "txt" | "md" | "log" | "rs" | "ts" | "js" | "css" => "text/plain; charset=utf-8",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::super::{auth::Authenticator, principal_router::test_router};
    use super::*;

    #[test]
    fn decodes_principal_path_segments_without_form_plus_rules() {
        assert_eq!(
            decode_segment("bot%2Fid+name").ok().as_deref(),
            Some("bot/id+name")
        );
        assert!(decode_segment("bad%2").is_err());
        assert!(decode_segment("bad%FF").is_err());
    }

    async fn call(
        router: &PrincipalRouter,
        method: &str,
        path: &str,
        body: impl Into<Body>,
    ) -> Response {
        router
            .fetch(
                Request::builder()
                    .method(method)
                    .uri(format!("/internal/cloud/{path}"))
                    .header(
                        "authorization",
                        format!(
                            "Bearer {}",
                            Authenticator::test_token("machine:inspect", "human")
                        ),
                    )
                    .body(body.into())
                    .unwrap(),
            )
            .await
    }
    async fn json_body(response: Response) -> Value {
        serde_json::from_slice(&to_bytes(response.into_body(), MAX_BYTES + 1).await.unwrap())
            .unwrap()
    }

    #[tokio::test]
    async fn filesystem_lifecycle_and_errors() {
        let dir = tempfile::tempdir().unwrap();
        let router = test_router(dir.path()).await;
        let response = call(&router, "GET", "fs/list?path=", "").await;
        assert_eq!(response.status(), 200);
        assert_eq!(
            json_body(response).await["workspacePath"],
            display(dir.path())
        );
        assert_eq!(call(&router, "GET", "fs/read", "").await.status(), 400);
        assert_eq!(
            call(&router, "GET", "fs/read?path=missing", "")
                .await
                .status(),
            404
        );
        let response = call(&router, "GET", "fs/read?path=.", "").await;
        assert_eq!(response.status(), 400);
        assert_eq!(json_body(response).await["code"], "is_directory");
        let response = call(
            &router,
            "POST",
            "fs/write?path=nested/a.bin",
            vec![0, 255, 42],
        )
        .await;
        assert_eq!(response.status(), 200);
        assert_eq!(json_body(response).await["size"], 3);
        assert_eq!(
            call(
                &router,
                "POST",
                "fs/write?path=nested/a.bin&overwrite=false",
                "oops"
            )
            .await
            .status(),
            409
        );
        let response = call(&router, "GET", "fs/read?path=nested/a.bin", "").await;
        assert_eq!(response.headers()["content-length"], "3");
        assert_eq!(
            response.headers()["content-type"],
            "application/octet-stream"
        );
        assert_eq!(
            to_bytes(response.into_body(), 10).await.unwrap().as_ref(),
            &[0, 255, 42]
        );
        assert_eq!(
            call(&router, "POST", "fs/mkdir", r#"{"path":"folder/sub"}"#)
                .await
                .status(),
            201
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "fs/move",
                r#"{"from":"nested/a.bin","to":"folder/b.bin"}"#
            )
            .await
            .status(),
            200
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "fs/move",
                r#"{"from":"nested","to":"folder"}"#
            )
            .await
            .status(),
            409
        );
        assert_eq!(
            call(&router, "DELETE", "fs?path=folder", "").await.status(),
            400
        );
        assert_eq!(
            call(&router, "DELETE", "fs?path=folder&recursive=true", "")
                .await
                .status(),
            200
        );
        assert_eq!(
            call(&router, "DELETE", "fs?path=.&recursive=true", "")
                .await
                .status(),
            400
        );
        #[cfg(unix)]
        assert_eq!(
            call(&router, "DELETE", "fs?path=/&recursive=true", "")
                .await
                .status(),
            400
        );
        assert_eq!(
            call(&router, "GET", "metrics?window=2h", "").await.status(),
            400
        );
        assert_eq!(
            call(&router, "GET", "metrics?window=12h", "")
                .await
                .status(),
            200
        );
        assert!(
            router
                .edit_ledger
                .lookup(&dir.path().join("nested/a.bin"), false)
                .is_none()
        );
        router.close().await.unwrap();
    }

    #[tokio::test]
    async fn size_caps_and_attribution() {
        let dir = tempfile::tempdir().unwrap();
        let router = test_router(dir.path()).await;
        std::fs::create_dir(dir.path().join("folder")).unwrap();
        let file = std::fs::File::create(dir.path().join("folder/large")).unwrap();
        file.set_len(MAX_BYTES as u64 + 1).unwrap();
        assert_eq!(
            call(&router, "GET", "fs/read?path=folder/large", "")
                .await
                .status(),
            413
        );
        assert_eq!(
            call(
                &router,
                "POST",
                "fs/write?path=too-large",
                vec![0; MAX_BYTES + 1]
            )
            .await
            .status(),
            413
        );
        assert!(!dir.path().join("too-large").exists());
        router
            .edit_ledger
            .record(dir.path().join("folder/large"), "bot", "write")
            .unwrap();
        let list = json_body(call(&router, "GET", "fs/list", "").await).await;
        let folder = list["entries"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["name"] == "folder")
            .unwrap();
        assert_eq!(folder["lastBotEdit"]["principalId"], "bot");
        router.close().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn symlinks_and_workspace_alias_guard() {
        let dir = tempfile::tempdir().unwrap();
        let router = test_router(dir.path()).await;
        std::os::unix::fs::symlink("missing", dir.path().join("broken")).unwrap();
        assert_eq!(
            call(&router, "DELETE", "fs?path=broken", "").await.status(),
            200
        );
        std::os::unix::fs::symlink(dir.path(), dir.path().join("alias")).unwrap();
        assert_eq!(
            call(&router, "DELETE", "fs?path=alias/../.&recursive=true", "")
                .await
                .status(),
            400
        );
        assert_eq!(
            call(&router, "DELETE", "fs?path=alias", "").await.status(),
            200
        );
        assert!(dir.path().exists());
        router.close().await.unwrap();
        let alias = dir.path().join("workspace-link");
        std::os::unix::fs::symlink(dir.path(), &alias).unwrap();
        let router = test_router(&alias).await;
        assert_eq!(
            call(&router, "DELETE", "fs?path=.&recursive=true", "")
                .await
                .status(),
            400
        );
        assert!(alias.exists());
        router.close().await.unwrap();
    }
}

use super::{fixed, Config};
use crate::direct_reply::{
    direct_error, direct_json, direct_peer_response, direct_receipt_response,
    direct_response, direct_response_bytes, direct_workflow_dag_response, WorkflowDagRequest,
};
use crate::archived_threads::direct_archived_response;
use crate::direct_route::{DirectReplay, DirectTarget};
use crate::{
    codex_goal, direct_peer_read, preview_file, project_roots, receipt_read, terminal_history,
    upload_read, workspace_read, Body,
};
use crate::forward;
use bytes::Bytes;
use http_body_util::Full;
use hyper::{header, Request, Response, StatusCode};
use serde_json::{Map, Value};
use std::net::IpAddr;
use std::time::Duration;
use tokio::time::timeout;

pub(crate) async fn direct_replay_response(
    cfg: &Config,
    ip: IpAddr,
    replay: DirectReplay,
) -> Response<Body> {
    let DirectReplay {
        method,
        uri,
        version,
        headers,
    } = replay;
    let mut req = Request::new(Full::new(Bytes::new()));
    *req.method_mut() = method;
    *req.uri_mut() = uri;
    *req.version_mut() = version;
    *req.headers_mut() = headers;
    match timeout(Duration::from_secs(60), forward(cfg, ip, req, None, None)).await {
        Ok(Ok(mut res)) => {
            let core_headers: Vec<_> = res
                .headers()
                .keys()
                .filter(|name| name.as_str().starts_with("x-cmc-core-"))
                .cloned()
                .collect();
            for name in core_headers {
                res.headers_mut().remove(name);
            }
            res.headers_mut().remove(header::CONNECTION);
            res.headers_mut().remove("keep-alive");
            res
        }
        _ => fixed(
            StatusCode::BAD_GATEWAY,
            Bytes::from_static(
                br#"{"error":"worker_connection_lost","submission":"uncertain"}"#,
            ),
        ),
    }
}

pub(crate) async fn direct_target_response(
    cfg: &Config,
    target: DirectTarget,
    range: Option<Vec<u8>>,
    head: bool,
    workspace_file: Option<header::HeaderValue>,
) -> Result<Response<Body>, ()> {
    Ok(match target {
        DirectTarget::ProjectRoots { all } => {
            use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
            let data = URL_SAFE_NO_PAD.decode(workspace_file.ok_or(())?.as_bytes()).map_err(|_| ())?;
            let mut input: Value = serde_json::from_slice(&data).map_err(|_| ())?;
            let key = if all { "roots" } else { "projects" };
            input.as_object_mut().ok_or(())?.insert("kind".into(), key.into());
            tokio::task::spawn_blocking(move || {
                let rows = project_roots::run(&input).map_err(|_| ())?;
                let mut response = Map::new();
                response.insert(key.into(), rows);
                Ok::<_, ()>(direct_json(StatusCode::OK, &Value::Object(response), head))
            }).await.map_err(|_| ())??
        }
        DirectTarget::WorkspaceDirectory => {
            workspace_read::respond_directory(workspace_file.ok_or(())?, head).await?
        }
        DirectTarget::PreviewFile => {
            preview_file::respond(workspace_file.ok_or(())?, range, head).await?
        }
        DirectTarget::WorkspaceDiff => {
            workspace_read::respond_diff(workspace_file.ok_or(())?, head).await?
        }
        DirectTarget::WorkspaceFile { raw } => {
            workspace_read::respond(workspace_file.ok_or(())?, raw, head).await?
        }
        DirectTarget::Terminal(input) => {
            let bytes = tokio::task::spawn_blocking(move || {
                let result = terminal_history::run(&input).ok()?;
                // The worker handles missing commands and restores lone UTF-16
                // code units when pagination cuts through a surrogate pair.
                let key = match input["kind"].as_str()? {
                    "output" if !result.is_null() && result.get("textUtf16").is_none() => "output",
                    "commands"
                        if !result
                            .as_array()?
                            .iter()
                            .any(|row| row.get("outputUtf16").is_some()) =>
                    {
                        "commands"
                    }
                    "events" => "events",
                    _ => return None,
                };
                let mut response = serde_json::Map::new();
                response.insert(key.to_owned(), result);
                serde_json::to_vec(&response).ok()
            })
            .await
            .map_err(|_| ())?
            .ok_or(())?;
            direct_response_bytes(StatusCode::OK, Bytes::from(bytes), head)
        }
        DirectTarget::Desktop(kind) => {
            let Some(file) = cfg.desktop_index_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            direct_response(file, kind, head).await
        }
        DirectTarget::ArchivedThreads(agent) => {
            let Some(desktop_file) = cfg.desktop_index_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            let Some(state_file) = cfg.state_store_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            direct_archived_response(desktop_file, state_file, agent, head).await
        }
        DirectTarget::CodexGoal(thread_id) => {
            let file = cfg.codex_goal_file.clone().ok_or(())?;
            let bytes = tokio::task::spawn_blocking(move || {
                let result = codex_goal::read_one(&file, &thread_id).ok()?;
                serde_json::to_vec(&result).ok()
            })
            .await
            .map_err(|_| ())?
            .ok_or(())?;
            direct_response_bytes(StatusCode::OK, Bytes::from(bytes), head)
        }
        DirectTarget::AutoContinue(thread_id) => {
            let Some(file) = cfg.state_store_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            direct_peer_response(
                file,
                direct_peer_read::Request::AutoContinue(thread_id),
                head,
            )
            .await
        }
        DirectTarget::WorkflowMessages(run_id) => {
            let Some(file) = cfg.cross_harness_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            direct_peer_response(file, direct_peer_read::Request::Workflow(run_id), head).await
        }
        DirectTarget::GrantMessages { id, limit } => {
            let Some(file) = cfg.cross_harness_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            direct_peer_response(file, direct_peer_read::Request::Grant { id, limit }, head)
                .await
        }
        DirectTarget::WorkflowDagRuns => {
            let Some(file) = cfg.workflow_dag_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            match direct_workflow_dag_response(file, WorkflowDagRequest::Runs, head).await {
                Some(response) => response,
                None => return Err(()),
            }
        }
        DirectTarget::WorkflowDagDetail(run_id) => {
            let Some(file) = cfg.workflow_dag_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            match direct_workflow_dag_response(file, WorkflowDagRequest::Detail(run_id), head).await
            {
                Some(response) => response,
                None => return Err(()),
            }
        }
        DirectTarget::LocalTasks => {
            let Some(file) = cfg.command_receipts_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            return direct_receipt_response(file, receipt_read::Request::List, head).await;
        }
        DirectTarget::LocalTask(request_id) => {
            let Some(file) = cfg.command_receipts_file.clone() else {
                return Ok(direct_error(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_server_error",
                    head,
                ));
            };
            return direct_receipt_response(file, receipt_read::Request::Get(request_id), head)
                .await;
        }
        DirectTarget::UploadImage(id) => {
            upload_read::direct_response(
                &cfg.uploads_dir(),
                true,
                &id,
                range.as_deref(),
                head,
            )
            .await
        }
        DirectTarget::UploadFile(id) => {
            upload_read::direct_response(
                &cfg.uploads_dir(),
                false,
                &id,
                range.as_deref(),
                head,
            )
            .await
        }
    })
}

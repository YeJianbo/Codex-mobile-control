use super::Body;
use crate::direct_route::{DirectReadKind, PINNED_SECTION_ID};
use crate::{desktop_index, direct_peer_read, receipt_read, workflow_dag_read};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::{header, Response, StatusCode};
use serde_json::{Map, Value};

pub(crate) fn direct_response_bytes(status: StatusCode, bytes: Bytes, head: bool) -> Response<Body> {
    let length = bytes.len();
    let body: Body = Full::new(if head { Bytes::new() } else { bytes })
        .map_err(|never| match never {})
        .boxed_unsync();
    let mut response = Response::new(body);
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CONTENT_LENGTH,
        header::HeaderValue::from_str(&length.to_string()).expect("numeric content length"),
    );
    response
}

pub(crate) fn direct_json(status: StatusCode, value: &serde_json::Value, head: bool) -> Response<Body> {
    let bytes = serde_json::to_vec(value)
        .unwrap_or_else(|_| br#"{"error":"internal_server_error"}"#.to_vec());
    direct_response_bytes(status, Bytes::from(bytes), head)
}

pub(crate) fn direct_error(status: StatusCode, message: &str, head: bool) -> Response<Body> {
    direct_json(status, &serde_json::json!({"error": message}), head)
}

enum DirectFailure {
    Read,
    Encode,
}

fn direct_bytes(kind: DirectReadKind, file: &str) -> Result<Bytes, DirectFailure> {
    let value = match kind {
        DirectReadKind::SidebarPins => {
            let input = serde_json::json!({"file": file, "sectionId": PINNED_SECTION_ID});
            let pinned =
                desktop_index::sidebar_pins(&input).map_err(|_| DirectFailure::Read)?;
            serde_json::json!({"pinned": pinned})
        }
        DirectReadKind::ThreadSections => {
            let input = serde_json::json!({"file": file});
            let sections = desktop_index::sections(&input).map_err(|_| DirectFailure::Read)?;
            serde_json::json!({"sections": sections})
        }
    };
    serde_json::to_vec(&value)
        .map(Bytes::from)
        .map_err(|_| DirectFailure::Encode)
}

pub(crate) async fn direct_response(file: String, kind: DirectReadKind, head: bool) -> Response<Body> {
    let result = tokio::task::spawn_blocking(move || direct_bytes(kind, &file)).await;
    match result {
        Ok(Ok(bytes)) => direct_response_bytes(StatusCode::OK, bytes, head),
        Ok(Err(DirectFailure::Read)) => {
            let (status, message) = match kind {
                DirectReadKind::SidebarPins => {
                    (StatusCode::BAD_REQUEST, "Desktop sidebar reader unavailable")
                }
                DirectReadKind::ThreadSections => {
                    (StatusCode::BAD_REQUEST, "会话分区读取失败，请稍后重试")
                }
            };
            direct_error(status, message, head)
        }
        Ok(Err(DirectFailure::Encode)) | Err(_) => direct_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_server_error",
            head,
        ),
    }
}

pub(crate) async fn direct_peer_response(
    file: String,
    request: direct_peer_read::Request,
    head: bool,
) -> Response<Body> {
    let result =
        tokio::task::spawn_blocking(move || direct_peer_read::read(&file, request)).await;
    match result {
        Ok(Ok(reply)) => {
            let status = match reply.status {
                200 => StatusCode::OK,
                400 => StatusCode::BAD_REQUEST,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            direct_response_bytes(status, Bytes::from(reply.body), head)
        }
        _ => direct_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_server_error",
            head,
        ),
    }
}

pub(crate) async fn direct_receipt_response(
    file: String,
    request: receipt_read::Request,
    head: bool,
) -> Result<Response<Body>, ()> {
    let result = tokio::task::spawn_blocking(move || receipt_read::read(&file, request)).await;
    match result {
        Ok(Ok(receipt_read::Reply::Ready(body))) => {
            Ok(direct_response_bytes(StatusCode::OK, Bytes::from(body), head))
        }
        Ok(Ok(receipt_read::Reply::NotFound)) => Ok(direct_error(
            StatusCode::NOT_FOUND,
            "未找到此请求的提交记录。",
            head,
        )),
        _ => Err(()),
    }
}

pub(crate) enum WorkflowDagRequest {
    Runs,
    Detail(String),
}

enum WorkflowDagBytes {
    Ready(Bytes),
    NotFound,
}

fn direct_workflow_dag_bytes(
    file: &str,
    request: &WorkflowDagRequest,
) -> Result<WorkflowDagBytes, ()> {
    let mut input = Map::new();
    input.insert("file".into(), Value::String(file.to_owned()));
    match request {
        WorkflowDagRequest::Runs => {
            input.insert("mode".into(), Value::String("list".into()));
            input.insert("limit".into(), Value::from(100));
        }
        WorkflowDagRequest::Detail(run_id) => {
            input.insert("mode".into(), Value::String("detail".into()));
            input.insert("runId".into(), Value::String(run_id.clone()));
        }
    }
    let value = workflow_dag_read::run(&Value::Object(input)).map_err(|_| ())?;
    match request {
        WorkflowDagRequest::Runs => {
            let runs = value.get("runs").and_then(Value::as_array).ok_or(())?;
            let body = serde_json::to_vec(&serde_json::json!({"runs": runs})).map_err(|_| ())?;
            Ok(WorkflowDagBytes::Ready(Bytes::from(body)))
        }
        WorkflowDagRequest::Detail(_) => {
            let run = value.get("run").ok_or(())?;
            if run.is_null() {
                return Ok(WorkflowDagBytes::NotFound);
            }
            let body = serde_json::to_vec(&serde_json::json!({"run": run})).map_err(|_| ())?;
            Ok(WorkflowDagBytes::Ready(Bytes::from(body)))
        }
    }
}

pub(crate) async fn direct_workflow_dag_response(
    file: String,
    request: WorkflowDagRequest,
    head: bool,
) -> Option<Response<Body>> {
    let result =
        tokio::task::spawn_blocking(move || direct_workflow_dag_bytes(&file, &request)).await;
    match result {
        Ok(Ok(WorkflowDagBytes::Ready(bytes))) => {
            let mut response = direct_response_bytes(StatusCode::OK, bytes, head);
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                header::HeaderValue::from_static("no-store"),
            );
            Some(response)
        }
        Ok(Ok(WorkflowDagBytes::NotFound)) => {
            let mut response = direct_error(StatusCode::NOT_FOUND, "DAG 运行不存在", head);
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                header::HeaderValue::from_static("no-store"),
            );
            Some(response)
        }
        _ => None,
    }
}

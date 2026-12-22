//! Minimal Server-Sent Events decoder over a byte stream.

use crate::error::{AgentError, Result};
use futures_util::{Stream, StreamExt};

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
}

/// Incremental SSE parser. Feed raw bytes, get complete events.
#[derive(Debug, Default)]
pub struct SseDecoder {
    buffer: Vec<u8>,
    event: Option<String>,
    data: Vec<String>,
}

impl SseDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Vec<SseEvent> {
        self.buffer.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(pos) = self.buffer.iter().position(|b| *b == b'\n') {
            let mut line: Vec<u8> = self.buffer.drain(..=pos).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            let line = String::from_utf8_lossy(&line).into_owned();
            self.line(&line, &mut out);
        }
        out
    }

    /// Flush a trailing event that was not terminated by a blank line.
    pub fn finish(&mut self) -> Option<SseEvent> {
        if !self.buffer.is_empty() {
            let rest = String::from_utf8_lossy(&std::mem::take(&mut self.buffer)).into_owned();
            let mut out = Vec::new();
            for line in rest.lines() {
                self.line(line, &mut out);
            }
            if let Some(event) = out.pop() {
                return Some(event);
            }
        }
        self.dispatch()
    }

    fn line(&mut self, line: &str, out: &mut Vec<SseEvent>) {
        if line.is_empty() {
            if let Some(event) = self.dispatch() {
                out.push(event);
            }
            return;
        }
        if line.starts_with(':') {
            return; // comment / keep-alive
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "event" => self.event = Some(value.to_string()),
            "data" => self.data.push(value.to_string()),
            _ => {}
        }
    }

    fn dispatch(&mut self) -> Option<SseEvent> {
        if self.data.is_empty() {
            self.event = None;
            return None;
        }
        Some(SseEvent {
            event: self.event.take(),
            data: std::mem::take(&mut self.data).join("\n"),
        })
    }
}

/// Turn an HTTP response body into a stream of SSE events.
pub fn sse_stream(
    response: reqwest::Response,
) -> impl Stream<Item = Result<SseEvent>> + Send + 'static {
    let bytes = response.bytes_stream();
    futures_util::stream::unfold(
        (
            bytes.boxed(),
            SseDecoder::new(),
            std::collections::VecDeque::new(),
            false,
        ),
        |(mut bytes, mut decoder, mut queue, mut ended)| async move {
            loop {
                if let Some(event) = queue.pop_front() {
                    return Some((Ok(event), (bytes, decoder, queue, ended)));
                }
                if ended {
                    return None;
                }
                match bytes.next().await {
                    Some(Ok(chunk)) => queue.extend(decoder.feed(chunk.as_ref())),
                    Some(Err(error)) => {
                        ended = true;
                        return Some((
                            Err(AgentError::Stream(error.to_string())),
                            (bytes, decoder, queue, ended),
                        ));
                    }
                    None => {
                        ended = true;
                        if let Some(event) = decoder.finish() {
                            queue.push_back(event);
                        }
                    }
                }
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_split_events() {
        let mut d = SseDecoder::new();
        assert!(d.feed(b"event: message_start\ndata: {\"a\"").is_empty());
        let events = d.feed(b":1}\n\ndata: [DONE]\r\n\r\n");
        assert_eq!(
            events,
            vec![
                SseEvent {
                    event: Some("message_start".into()),
                    data: "{\"a\":1}".into()
                },
                SseEvent {
                    event: None,
                    data: "[DONE]".into()
                }
            ]
        );
    }

    #[test]
    fn ignores_comments_and_joins_multiline_data() {
        let mut d = SseDecoder::new();
        let events = d.feed(b": ping\ndata: a\ndata: b\n\n");
        assert_eq!(events[0].data, "a\nb");
    }

    #[test]
    fn flushes_unterminated_tail() {
        let mut d = SseDecoder::new();
        assert!(d.feed(b"data: tail").is_empty());
        assert_eq!(d.finish().unwrap().data, "tail");
    }
}

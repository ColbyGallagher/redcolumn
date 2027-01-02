//! Shared async byte payload between JavaScript (producer) and the OLE `IStream` (consumer).

use std::sync::{Condvar, Mutex};
#[cfg(test)]
use std::time::Duration;

/// State of the virtual file's bytes.
#[derive(Debug)]
pub enum PayloadState {
    /// Bytes are still being extracted by JavaScript.
    Pending,
    /// Complete PDF bytes have arrived.
    Ready(Vec<u8>),
    /// Extraction failed or was cancelled.
    Failed,
}

/// Thread-safe shared state for a single virtual drag operation.
pub struct SharedPayload {
    file_name: String,
    state: Mutex<PayloadState>,
    cv: Condvar,
}

impl SharedPayload {
    pub fn new(file_name: String) -> Self {
        Self {
            file_name,
            state: Mutex::new(PayloadState::Pending),
            cv: Condvar::new(),
        }
    }

    pub fn file_name(&self) -> &str {
        &self.file_name
    }

    /// Supply the finished PDF bytes. Returns `true` if the payload was still pending.
    pub fn finish(&self, data: Vec<u8>) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*guard, PayloadState::Pending) {
            return false;
        }
        *guard = PayloadState::Ready(data);
        self.cv.notify_all();
        true
    }

    /// Mark the payload as failed/cancelled so any blocked `IStream` call aborts cleanly.
    /// Returns `true` if the payload was still pending.
    pub fn fail(&self) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*guard, PayloadState::Pending) {
            return false;
        }
        *guard = PayloadState::Failed;
        self.cv.notify_all();
        true
    }

    /// Wait until the payload is either `Ready` or `Failed`, then invoke `f` with the bytes
    /// (or `None` if `Failed`).
    pub fn wait_and_read<R>(&self, f: impl FnOnce(Option<&[u8]>) -> R) -> R {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while matches!(*guard, PayloadState::Pending) {
            guard = self.cv.wait(guard).unwrap_or_else(|e| e.into_inner());
        }
        match &*guard {
            PayloadState::Ready(bytes) => f(Some(bytes.as_slice())),
            PayloadState::Failed => f(None),
            PayloadState::Pending => unreachable!(),
        }
    }

    /// Non-blocking check of whether the payload is resolved.
    pub fn is_pending(&self) -> bool {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        matches!(*guard, PayloadState::Pending)
    }

    /// Wait with a timeout (used in tests).
    #[cfg(test)]
    pub fn wait_timeout_len(&self, timeout: Duration) -> Option<Result<usize, ()>> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (g, _) = self
            .cv
            .wait_timeout_while(guard, timeout, |s| matches!(s, PayloadState::Pending))
            .unwrap_or_else(|e| e.into_inner());
        guard = g;
        match &*guard {
            PayloadState::Pending => None,
            PayloadState::Ready(b) => Some(Ok(b.len())),
            PayloadState::Failed => Some(Err(())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    #[test]
    fn finish_unblocks_waiter_with_exact_bytes() {
        let payload = Arc::new(SharedPayload::new("plan pages 1-2.pdf".into()));
        let p2 = Arc::clone(&payload);
        let handle = thread::spawn(move || {
            p2.wait_and_read(|opt| opt.map(|b| b.to_vec()))
        });
        thread::sleep(Duration::from_millis(20));
        assert!(payload.finish(b"%PDF-1.7\nhello".to_vec()));
        // Second finish/fail is ignored.
        assert!(!payload.finish(b"other".to_vec()));
        assert!(!payload.fail());
        assert_eq!(handle.join().unwrap(), Some(b"%PDF-1.7\nhello".to_vec()));
    }

    #[test]
    fn fail_unblocks_waiter_with_none() {
        let payload = Arc::new(SharedPayload::new("plan.pdf".into()));
        let p2 = Arc::clone(&payload);
        let handle = thread::spawn(move || p2.wait_and_read(|opt| opt.map(|b| b.len())));
        thread::sleep(Duration::from_millis(20));
        assert!(payload.fail());
        assert!(!payload.finish(b"%PDF-1.7".to_vec()));
        assert_eq!(handle.join().unwrap(), None);
    }

    #[test]
    fn wait_timeout_returns_none_while_pending() {
        let payload = SharedPayload::new("a.pdf".into());
        assert_eq!(payload.wait_timeout_len(Duration::from_millis(10)), None);
        assert!(payload.is_pending());
        assert!(payload.finish(vec![1, 2, 3]));
        assert!(!payload.is_pending());
        assert_eq!(payload.wait_timeout_len(Duration::from_millis(10)), Some(Ok(3)));
    }
}

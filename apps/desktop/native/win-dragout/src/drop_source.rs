//! COM `IDropSource` implementation.
//!
//! Detaches `AttachThreadInput` as soon as the mouse button is released or Escape is pressed,
//! so Electron's UI thread is immediately decoupled before any drop target runs `IDropTarget::Drop`.
//! Also detects drops back onto our own process's windows and cancels them cleanly to prevent
//! both self-insertion and in-process COM reentrancy deadlocks.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use windows::Win32::Foundation::{
    BOOL, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, POINT, S_OK,
};
use windows::Win32::System::Ole::{IDropSource, IDropSource_Impl, DROPEFFECT};
use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentProcessId};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetWindowThreadProcessId, WindowFromPoint,
};
use windows_core::{implement, HRESULT};

fn is_cursor_over_current_process() -> bool {
    let mut pt = POINT::default();
    if unsafe { GetCursorPos(&mut pt) }.is_err() {
        return false;
    }
    let hwnd = unsafe { WindowFromPoint(pt) };
    if hwnd.0.is_null() {
        return false;
    }
    let mut pid = 0u32;
    unsafe {
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
    }
    pid != 0 && pid == unsafe { GetCurrentProcessId() }
}

#[implement(IDropSource)]
pub struct VirtualDropSource {
    sta_tid: u32,
    ui_tid: u32,
    attached: Arc<AtomicBool>,
    cancelled: Arc<AtomicBool>,
    dropped_on_self: Arc<AtomicBool>,
}

impl VirtualDropSource {
    pub fn new(
        sta_tid: u32,
        ui_tid: u32,
        attached: Arc<AtomicBool>,
        cancelled: Arc<AtomicBool>,
        dropped_on_self: Arc<AtomicBool>,
    ) -> Self {
        Self {
            sta_tid,
            ui_tid,
            attached,
            cancelled,
            dropped_on_self,
        }
    }

    fn detach_if_attached(&self) {
        if self.attached.swap(false, Ordering::AcqRel) {
            unsafe {
                let _ = AttachThreadInput(self.sta_tid, self.ui_tid, BOOL(0));
            }
        }
    }
}

impl IDropSource_Impl for VirtualDropSource_Impl {
    fn QueryContinueDrag(&self, fescapepressed: BOOL, grfkeystate: MODIFIERKEYS_FLAGS) -> HRESULT {
        if fescapepressed.as_bool() || self.cancelled.load(Ordering::Acquire) {
            self.detach_if_attached();
            return DRAGDROP_S_CANCEL;
        }
        if (grfkeystate.0 & MK_LBUTTON.0) == 0 {
            self.detach_if_attached();
            if is_cursor_over_current_process() {
                self.dropped_on_self.store(true, Ordering::Release);
                return DRAGDROP_S_CANCEL;
            }
            return DRAGDROP_S_DROP;
        }
        S_OK
    }

    fn GiveFeedback(&self, _dweffect: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_continue_drag_handles_escape_cancel_and_lbutton() {
        let attached = Arc::new(AtomicBool::new(false));
        let cancelled = Arc::new(AtomicBool::new(false));
        let self_drop = Arc::new(AtomicBool::new(false));
        let src: IDropSource = VirtualDropSource::new(
            0,
            0,
            Arc::clone(&attached),
            Arc::clone(&cancelled),
            Arc::clone(&self_drop),
        )
        .into();

        // While left button is held and Escape is not pressed: continue.
        assert_eq!(unsafe { src.QueryContinueDrag(BOOL(0), MK_LBUTTON) }, S_OK);
        // Escape pressed: cancel.
        assert_eq!(
            unsafe { src.QueryContinueDrag(BOOL(1), MK_LBUTTON) },
            DRAGDROP_S_CANCEL
        );
        // Programmatic cancel: cancel.
        cancelled.store(true, Ordering::Release);
        assert_eq!(
            unsafe { src.QueryContinueDrag(BOOL(0), MK_LBUTTON) },
            DRAGDROP_S_CANCEL
        );
        // Default cursors.
        assert_eq!(
            unsafe { src.GiveFeedback(DROPEFFECT(1)) },
            DRAGDROP_S_USEDEFAULTCURSORS
        );
    }
}

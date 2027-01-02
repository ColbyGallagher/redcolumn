//! Windows OLE virtual-file async drag-out native addon for Electron.
//!
//! Exports:
//! - `start(fileName: string, icon: { width, height, offsetX, offsetY, bgra } | null, onEvent: (ev) => void): string`
//! - `finish(id: string, data: Uint8Array): boolean`
//! - `fail(id: string): boolean`
//! - `cancel(id: string): boolean`
//! - `cancelAll(): void`
//! - `hasActiveFileName(fileName: string): boolean`

pub mod data_object;
pub mod drag;
mod drop_source;
mod napi;
pub mod payload;
pub mod stream;

use std::collections::HashMap;
use std::ffi::{c_char, c_void};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;

use crate::drag::{start_virtual_drag, DragEvent, DragIcon, DragSession};
use crate::napi::{
    api, get_bytes, get_string, init_api, make_bool, make_string, make_undefined,
    napi_callback_info, napi_env, napi_threadsafe_function, napi_value, throw_error,
    NAPI_FUNCTION, NAPI_OBJECT, NAPI_OK, NAPI_TSFN_NONBLOCKING, NAPI_TSFN_RELEASE,
};

struct SessionRegistry {
    next_id: AtomicU64,
    sessions: Mutex<HashMap<String, Arc<DragSession>>>,
}

impl SessionRegistry {
    fn new() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            sessions: Mutex::new(HashMap::new()),
        }
    }

    fn next_id(&self) -> String {
        format!("vd-{}", self.next_id.fetch_add(1, Ordering::Relaxed))
    }

    fn insert(&self, id: String, session: Arc<DragSession>) {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, session);
    }

    fn get(&self, id: &str) -> Option<Arc<DragSession>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
    }

    fn remove(&self, id: &str) {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
    }

    fn cancel_all(&self) {
        let all: Vec<Arc<DragSession>> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain()
            .map(|(_, s)| s)
            .collect();
        for s in all {
            s.cancel();
        }
    }

    fn has_active_file_name(&self, name: &str) -> bool {
        let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .values()
            .any(|s| s.is_active() && s.file_name().eq_ignore_ascii_case(name))
    }
}

fn registry() -> &'static SessionRegistry {
    static REG: OnceLock<SessionRegistry> = OnceLock::new();
    REG.get_or_init(SessionRegistry::new)
}

struct TsfnWrapper(napi_threadsafe_function);
unsafe impl Send for TsfnWrapper {}
unsafe impl Sync for TsfnWrapper {}

impl Drop for TsfnWrapper {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                (api().release_threadsafe_function)(self.0, NAPI_TSFN_RELEASE);
            }
        }
    }
}

struct JsEventPayload {
    id: String,
    event: DragEvent,
}

unsafe extern "C" fn call_js_event(
    env: napi_env,
    js_callback: napi_value,
    _context: *mut c_void,
    data: *mut c_void,
) {
    let payload = Box::from_raw(data as *mut JsEventPayload);
    if env.is_null() || js_callback.is_null() {
        return;
    }
    let a = api();
    let mut obj = std::ptr::null_mut();
    if (a.create_object)(env, &mut obj) != NAPI_OK {
        return;
    }
    let id_val = make_string(env, &payload.id);
    (a.set_named_property)(env, obj, b"id\0".as_ptr() as *const c_char, id_val);

    match payload.event {
        DragEvent::DragEnded {
            result,
            async_started,
            dropped_on_self,
            effect,
        } => {
            let ty = make_string(env, "drag-ended");
            let res = make_string(env, result);
            let async_v = make_bool(env, async_started);
            let self_v = make_bool(env, dropped_on_self);
            let mut eff_v = std::ptr::null_mut();
            (a.create_uint32)(env, effect, &mut eff_v);
            (a.set_named_property)(env, obj, b"type\0".as_ptr() as *const c_char, ty);
            (a.set_named_property)(env, obj, b"result\0".as_ptr() as *const c_char, res);
            (a.set_named_property)(env, obj, b"asyncStarted\0".as_ptr() as *const c_char, async_v);
            (a.set_named_property)(env, obj, b"droppedOnSelf\0".as_ptr() as *const c_char, self_v);
            (a.set_named_property)(env, obj, b"effect\0".as_ptr() as *const c_char, eff_v);
        }
        DragEvent::EndOperation { hresult, effect } => {
            let ty = make_string(env, "end-operation");
            let mut hr_v = std::ptr::null_mut();
            let mut eff_v = std::ptr::null_mut();
            (a.create_int32)(env, hresult, &mut hr_v);
            (a.create_uint32)(env, effect, &mut eff_v);
            (a.set_named_property)(env, obj, b"type\0".as_ptr() as *const c_char, ty);
            (a.set_named_property)(env, obj, b"hresult\0".as_ptr() as *const c_char, hr_v);
            (a.set_named_property)(env, obj, b"effect\0".as_ptr() as *const c_char, eff_v);
        }
        DragEvent::Finished => {
            registry().remove(&payload.id);
            let ty = make_string(env, "finished");
            (a.set_named_property)(env, obj, b"type\0".as_ptr() as *const c_char, ty);
        }
    }

    let recv = make_undefined(env);
    let mut ret = std::ptr::null_mut();
    (a.call_function)(env, recv, js_callback, 1, &obj, &mut ret);
}

unsafe fn parse_icon(env: napi_env, val: napi_value) -> Option<DragIcon> {
    let a = api();
    let mut ty = 0;
    if (a.typeof_)(env, val, &mut ty) != NAPI_OK || ty != NAPI_OBJECT {
        return None;
    }
    let get_i32 = |name: &[u8]| -> Option<i32> {
        let mut prop = std::ptr::null_mut();
        if (a.get_named_property)(env, val, name.as_ptr() as *const c_char, &mut prop) != NAPI_OK {
            return None;
        }
        let mut v = 0i32;
        if (a.get_value_int32)(env, prop, &mut v) != NAPI_OK {
            return None;
        }
        Some(v)
    };
    let width = get_i32(b"width\0")?;
    let height = get_i32(b"height\0")?;
    let offset_x = get_i32(b"offsetX\0").unwrap_or(width / 2);
    let offset_y = get_i32(b"offsetY\0").unwrap_or(height / 2);
    let mut bgra_prop = std::ptr::null_mut();
    if (a.get_named_property)(env, val, b"bgra\0".as_ptr() as *const c_char, &mut bgra_prop)
        != NAPI_OK
    {
        return None;
    }
    let bgra = get_bytes(env, bgra_prop)?;
    Some(DragIcon {
        width,
        height,
        offset_x,
        offset_y,
        bgra,
    })
}

unsafe extern "C" fn js_start(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = api();
    let mut argc = 3usize;
    let mut argv = [std::ptr::null_mut(); 3];
    if (a.get_cb_info)(
        env,
        info,
        &mut argc,
        argv.as_mut_ptr(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    ) != NAPI_OK
        || argc < 1
    {
        return throw_error(env, "start(fileName, icon, onEvent) requires fileName");
    }

    let Some(file_name) = get_string(env, argv[0]) else {
        return throw_error(env, "fileName must be a string");
    };
    let icon = if argc >= 2 {
        parse_icon(env, argv[1])
    } else {
        None
    };

    let tsfn = if argc >= 3 {
        let mut ty = 0;
        if (a.typeof_)(env, argv[2], &mut ty) == NAPI_OK && ty == NAPI_FUNCTION {
            let res_name = make_string(env, "win-dragout");
            let mut f: napi_threadsafe_function = std::ptr::null_mut();
            let status = (a.create_threadsafe_function)(
                env,
                argv[2],
                std::ptr::null_mut(),
                res_name,
                0,
                1,
                std::ptr::null_mut(),
                None,
                std::ptr::null_mut(),
                Some(call_js_event),
                &mut f,
            );
            if status == NAPI_OK && !f.is_null() {
                // Do not keep the Node/Electron event loop alive on quit.
                let _ = (a.unref_threadsafe_function)(env, f);
                Some(Arc::new(TsfnWrapper(f)))
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    // Release any Chromium window mouse capture on the Electron UI thread before handing off to
    // the dedicated STA thread's DoDragDrop.
    let ui_tid = GetCurrentThreadId();
    let _ = ReleaseCapture();

    let id = registry().next_id();
    let id_for_cb = id.clone();

    let on_event: Arc<dyn Fn(DragEvent) + Send + Sync> = Arc::new(move |ev: DragEvent| {
        let id = id_for_cb.clone();
        if let Some(ref wrapper) = tsfn {
            let boxed = Box::new(JsEventPayload { id, event: ev });
            let ptr = Box::into_raw(boxed) as *mut c_void;
            let status = (api().call_threadsafe_function)(wrapper.0, ptr, NAPI_TSFN_NONBLOCKING);
            if status != NAPI_OK {
                drop(Box::from_raw(ptr as *mut JsEventPayload));
            }
        } else if matches!(ev, DragEvent::Finished) {
            registry().remove(&id);
        }
    });

    match start_virtual_drag(file_name, ui_tid, icon, on_event) {
        Ok(session) => {
            registry().insert(id.clone(), session);
            make_string(env, &id)
        }
        Err(e) => throw_error(env, &format!("failed to start drag thread: {e}")),
    }
}

unsafe extern "C" fn js_finish(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = api();
    let mut argc = 2usize;
    let mut argv = [std::ptr::null_mut(); 2];
    if (a.get_cb_info)(
        env,
        info,
        &mut argc,
        argv.as_mut_ptr(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    ) != NAPI_OK
        || argc < 2
    {
        return make_bool(env, false);
    }
    let Some(id) = get_string(env, argv[0]) else {
        return make_bool(env, false);
    };
    let Some(bytes) = get_bytes(env, argv[1]) else {
        return make_bool(env, false);
    };
    let ok = registry().get(&id).is_some_and(|s| s.finish(bytes));
    make_bool(env, ok)
}

unsafe extern "C" fn js_fail(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = api();
    let mut argc = 1usize;
    let mut argv = [std::ptr::null_mut(); 1];
    if (a.get_cb_info)(
        env,
        info,
        &mut argc,
        argv.as_mut_ptr(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    ) != NAPI_OK
        || argc < 1
    {
        return make_bool(env, false);
    }
    let Some(id) = get_string(env, argv[0]) else {
        return make_bool(env, false);
    };
    let ok = registry().get(&id).is_some_and(|s| s.fail());
    make_bool(env, ok)
}

unsafe extern "C" fn js_cancel(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = api();
    let mut argc = 1usize;
    let mut argv = [std::ptr::null_mut(); 1];
    if (a.get_cb_info)(
        env,
        info,
        &mut argc,
        argv.as_mut_ptr(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    ) != NAPI_OK
        || argc < 1
    {
        return make_bool(env, false);
    }
    let Some(id) = get_string(env, argv[0]) else {
        return make_bool(env, false);
    };
    if let Some(s) = registry().get(&id) {
        s.cancel();
        return make_bool(env, true);
    }
    make_bool(env, false)
}

unsafe extern "C" fn js_cancel_all(env: napi_env, _info: napi_callback_info) -> napi_value {
    registry().cancel_all();
    make_undefined(env)
}

unsafe extern "C" fn js_has_active_file_name(env: napi_env, info: napi_callback_info) -> napi_value {
    let a = api();
    let mut argc = 1usize;
    let mut argv = [std::ptr::null_mut(); 1];
    if (a.get_cb_info)(
        env,
        info,
        &mut argc,
        argv.as_mut_ptr(),
        std::ptr::null_mut(),
        std::ptr::null_mut(),
    ) != NAPI_OK
        || argc < 1
    {
        return make_bool(env, false);
    }
    let Some(name) = get_string(env, argv[0]) else {
        return make_bool(env, false);
    };
    make_bool(env, registry().has_active_file_name(&name))
}

unsafe fn export_fn(
    env: napi_env,
    exports: napi_value,
    name: &'static [u8],
    cb: unsafe extern "C" fn(napi_env, napi_callback_info) -> napi_value,
) {
    let a = api();
    let mut func = std::ptr::null_mut();
    if (a.create_function)(
        env,
        name.as_ptr() as *const c_char,
        name.len() - 1,
        Some(cb),
        std::ptr::null_mut(),
        &mut func,
    ) == NAPI_OK
    {
        (a.set_named_property)(env, exports, name.as_ptr() as *const c_char, func);
    }
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(
    env: napi_env,
    exports: napi_value,
) -> napi_value {
    if init_api().is_none() {
        return std::ptr::null_mut();
    }
    export_fn(env, exports, b"start\0", js_start);
    export_fn(env, exports, b"finish\0", js_finish);
    export_fn(env, exports, b"fail\0", js_fail);
    export_fn(env, exports, b"cancel\0", js_cancel);
    export_fn(env, exports, b"cancelAll\0", js_cancel_all);
    export_fn(env, exports, b"hasActiveFileName\0", js_has_active_file_name);
    exports
}

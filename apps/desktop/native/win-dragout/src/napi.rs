//! Minimal dynamic N-API v4+ bindings resolved from the host executable (`node.exe`,
//! `electron.exe`, or packaged `redcolumn.exe`) via `GetModuleHandleW(NULL)` + `GetProcAddress`.
//!
//! This avoids linking against `node.lib`, requires zero npm dependencies, and works identically
//! across Node unit tests, unpackaged Electron, and packaged Electron on x64 and arm64.

#![allow(non_camel_case_types, non_snake_case, dead_code)]

use std::ffi::{c_char, c_void, CString};
use std::sync::OnceLock;

use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_core::PCSTR;

pub type napi_env = *mut c_void;
pub type napi_value = *mut c_void;
pub type napi_callback_info = *mut c_void;
pub type napi_threadsafe_function = *mut c_void;
pub type napi_status = i32;

pub const NAPI_OK: napi_status = 0;

pub const NAPI_UNDEFINED: i32 = 0;
pub const NAPI_NULL: i32 = 1;
pub const NAPI_BOOLEAN: i32 = 2;
pub const NAPI_NUMBER: i32 = 3;
pub const NAPI_STRING: i32 = 4;
pub const NAPI_OBJECT: i32 = 6;
pub const NAPI_FUNCTION: i32 = 7;

pub const NAPI_TSFN_NONBLOCKING: i32 = 0;
pub const NAPI_TSFN_BLOCKING: i32 = 1;
pub const NAPI_TSFN_RELEASE: i32 = 0;
pub const NAPI_TSFN_ABORT: i32 = 1;

pub type napi_callback =
    Option<unsafe extern "C" fn(env: napi_env, info: napi_callback_info) -> napi_value>;
pub type napi_finalize = Option<
    unsafe extern "C" fn(env: napi_env, finalize_data: *mut c_void, finalize_hint: *mut c_void),
>;
pub type napi_threadsafe_function_call_js = Option<
    unsafe extern "C" fn(
        env: napi_env,
        js_callback: napi_value,
        context: *mut c_void,
        data: *mut c_void,
    ),
>;

pub struct NapiApi {
    pub create_function: unsafe extern "C" fn(
        env: napi_env,
        utf8name: *const c_char,
        length: usize,
        cb: napi_callback,
        data: *mut c_void,
        result: *mut napi_value,
    ) -> napi_status,
    pub set_named_property: unsafe extern "C" fn(
        env: napi_env,
        object: napi_value,
        utf8name: *const c_char,
        value: napi_value,
    ) -> napi_status,
    pub get_named_property: unsafe extern "C" fn(
        env: napi_env,
        object: napi_value,
        utf8name: *const c_char,
        result: *mut napi_value,
    ) -> napi_status,
    pub get_cb_info: unsafe extern "C" fn(
        env: napi_env,
        cbinfo: napi_callback_info,
        argc: *mut usize,
        argv: *mut napi_value,
        this_arg: *mut napi_value,
        data: *mut *mut c_void,
    ) -> napi_status,
    pub get_value_string_utf8: unsafe extern "C" fn(
        env: napi_env,
        value: napi_value,
        buf: *mut c_char,
        bufsize: usize,
        result: *mut usize,
    ) -> napi_status,
    pub get_value_int32:
        unsafe extern "C" fn(env: napi_env, value: napi_value, result: *mut i32) -> napi_status,
    pub is_typedarray:
        unsafe extern "C" fn(env: napi_env, value: napi_value, result: *mut bool) -> napi_status,
    pub get_typedarray_info: unsafe extern "C" fn(
        env: napi_env,
        typedarray: napi_value,
        typ: *mut i32,
        length: *mut usize,
        data: *mut *mut c_void,
        arraybuffer: *mut napi_value,
        byte_offset: *mut usize,
    ) -> napi_status,
    pub is_buffer:
        unsafe extern "C" fn(env: napi_env, value: napi_value, result: *mut bool) -> napi_status,
    pub get_buffer_info: unsafe extern "C" fn(
        env: napi_env,
        value: napi_value,
        data: *mut *mut c_void,
        length: *mut usize,
    ) -> napi_status,
    pub typeof_:
        unsafe extern "C" fn(env: napi_env, value: napi_value, result: *mut i32) -> napi_status,
    pub create_string_utf8: unsafe extern "C" fn(
        env: napi_env,
        str_: *const c_char,
        length: usize,
        result: *mut napi_value,
    ) -> napi_status,
    pub create_int32:
        unsafe extern "C" fn(env: napi_env, value: i32, result: *mut napi_value) -> napi_status,
    pub create_uint32:
        unsafe extern "C" fn(env: napi_env, value: u32, result: *mut napi_value) -> napi_status,
    pub get_boolean:
        unsafe extern "C" fn(env: napi_env, value: bool, result: *mut napi_value) -> napi_status,
    pub get_undefined:
        unsafe extern "C" fn(env: napi_env, result: *mut napi_value) -> napi_status,
    pub create_object:
        unsafe extern "C" fn(env: napi_env, result: *mut napi_value) -> napi_status,
    pub throw_error: unsafe extern "C" fn(
        env: napi_env,
        code: *const c_char,
        msg: *const c_char,
    ) -> napi_status,
    pub create_threadsafe_function: unsafe extern "C" fn(
        env: napi_env,
        func: napi_value,
        async_resource: napi_value,
        async_resource_name: napi_value,
        max_queue_size: usize,
        initial_thread_count: usize,
        thread_finalize_data: *mut c_void,
        thread_finalize_cb: napi_finalize,
        context: *mut c_void,
        call_js_cb: napi_threadsafe_function_call_js,
        result: *mut napi_threadsafe_function,
    ) -> napi_status,
    pub call_threadsafe_function: unsafe extern "C" fn(
        func: napi_threadsafe_function,
        data: *mut c_void,
        is_blocking: i32,
    ) -> napi_status,
    pub release_threadsafe_function:
        unsafe extern "C" fn(func: napi_threadsafe_function, mode: i32) -> napi_status,
    pub unref_threadsafe_function:
        unsafe extern "C" fn(env: napi_env, func: napi_threadsafe_function) -> napi_status,
    pub call_function: unsafe extern "C" fn(
        env: napi_env,
        recv: napi_value,
        func: napi_value,
        argc: usize,
        argv: *const napi_value,
        result: *mut napi_value,
    ) -> napi_status,
}

static API: OnceLock<NapiApi> = OnceLock::new();

unsafe fn resolve<T>(module: windows::Win32::Foundation::HMODULE, name: &[u8]) -> Option<T> {
    let proc = GetProcAddress(module, PCSTR(name.as_ptr()))?;
    Some(std::mem::transmute_copy(&proc))
}

pub fn init_api() -> Option<&'static NapiApi> {
    if let Some(api) = API.get() {
        return Some(api);
    }
    let module = unsafe { GetModuleHandleW(None).ok()? };
    let api = unsafe {
        NapiApi {
            create_function: resolve(module, b"napi_create_function\0")?,
            set_named_property: resolve(module, b"napi_set_named_property\0")?,
            get_named_property: resolve(module, b"napi_get_named_property\0")?,
            get_cb_info: resolve(module, b"napi_get_cb_info\0")?,
            get_value_string_utf8: resolve(module, b"napi_get_value_string_utf8\0")?,
            get_value_int32: resolve(module, b"napi_get_value_int32\0")?,
            is_typedarray: resolve(module, b"napi_is_typedarray\0")?,
            get_typedarray_info: resolve(module, b"napi_get_typedarray_info\0")?,
            is_buffer: resolve(module, b"napi_is_buffer\0")?,
            get_buffer_info: resolve(module, b"napi_get_buffer_info\0")?,
            typeof_: resolve(module, b"napi_typeof\0")?,
            create_string_utf8: resolve(module, b"napi_create_string_utf8\0")?,
            create_int32: resolve(module, b"napi_create_int32\0")?,
            create_uint32: resolve(module, b"napi_create_uint32\0")?,
            get_boolean: resolve(module, b"napi_get_boolean\0")?,
            get_undefined: resolve(module, b"napi_get_undefined\0")?,
            create_object: resolve(module, b"napi_create_object\0")?,
            throw_error: resolve(module, b"napi_throw_error\0")?,
            create_threadsafe_function: resolve(module, b"napi_create_threadsafe_function\0")?,
            call_threadsafe_function: resolve(module, b"napi_call_threadsafe_function\0")?,
            release_threadsafe_function: resolve(module, b"napi_release_threadsafe_function\0")?,
            unref_threadsafe_function: resolve(module, b"napi_unref_threadsafe_function\0")?,
            call_function: resolve(module, b"napi_call_function\0")?,
        }
    };
    let _ = API.set(api);
    API.get()
}

pub fn api() -> &'static NapiApi {
    API.get().expect("N-API not initialized")
}

pub unsafe fn get_string(env: napi_env, val: napi_value) -> Option<String> {
    let a = api();
    let mut ty = 0;
    if (a.typeof_)(env, val, &mut ty) != NAPI_OK || ty != NAPI_STRING {
        return None;
    }
    let mut len = 0usize;
    if (a.get_value_string_utf8)(env, val, std::ptr::null_mut(), 0, &mut len) != NAPI_OK {
        return None;
    }
    let mut buf = vec![0u8; len + 1];
    let mut written = 0usize;
    if (a.get_value_string_utf8)(env, val, buf.as_mut_ptr() as *mut c_char, buf.len(), &mut written)
        != NAPI_OK
    {
        return None;
    }
    buf.truncate(written);
    String::from_utf8(buf).ok()
}

pub unsafe fn get_bytes(env: napi_env, val: napi_value) -> Option<Vec<u8>> {
    let a = api();
    let mut is_buf = false;
    if (a.is_buffer)(env, val, &mut is_buf) == NAPI_OK && is_buf {
        let mut ptr: *mut c_void = std::ptr::null_mut();
        let mut len = 0usize;
        if (a.get_buffer_info)(env, val, &mut ptr, &mut len) == NAPI_OK {
            if len == 0 {
                return Some(Vec::new());
            }
            return Some(std::slice::from_raw_parts(ptr as *const u8, len).to_vec());
        }
    }
    let mut is_ta = false;
    if (a.is_typedarray)(env, val, &mut is_ta) == NAPI_OK && is_ta {
        let mut ta_type = 0i32;
        let mut len = 0usize;
        let mut ptr: *mut c_void = std::ptr::null_mut();
        let mut ab: napi_value = std::ptr::null_mut();
        let mut offset = 0usize;
        if (a.get_typedarray_info)(env, val, &mut ta_type, &mut len, &mut ptr, &mut ab, &mut offset)
            == NAPI_OK
        {
            // Uint8Array = 1, Uint8ClampedArray = 2
            if ta_type == 1 || ta_type == 2 {
                if len == 0 {
                    return Some(Vec::new());
                }
                return Some(std::slice::from_raw_parts(ptr as *const u8, len).to_vec());
            }
        }
    }
    None
}

pub unsafe fn make_string(env: napi_env, s: &str) -> napi_value {
    let mut out = std::ptr::null_mut();
    (api().create_string_utf8)(env, s.as_ptr() as *const c_char, s.len(), &mut out);
    out
}

pub unsafe fn make_bool(env: napi_env, b: bool) -> napi_value {
    let mut out = std::ptr::null_mut();
    (api().get_boolean)(env, b, &mut out);
    out
}

pub unsafe fn make_undefined(env: napi_env) -> napi_value {
    let mut out = std::ptr::null_mut();
    (api().get_undefined)(env, &mut out);
    out
}

pub unsafe fn throw_error(env: napi_env, msg: &str) -> napi_value {
    if let Ok(cmsg) = CString::new(msg) {
        (api().throw_error)(env, std::ptr::null(), cmsg.as_ptr());
    }
    std::ptr::null_mut()
}

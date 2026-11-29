"""Launch a process tree that can be stopped even if its launcher exits first."""

import ctypes
from ctypes import wintypes
from contextlib import ExitStack, contextmanager, suppress
import os
import signal
import subprocess

import psutil

if os.name == "nt":
    import _winapi
    import msvcrt


class BasicJobLimits(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_longlong), ("PerJobUserTimeLimit", ctypes.c_longlong),
        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD),
    ]


class ExtendedJobLimits(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", BasicJobLimits), ("IoInfo", ctypes.c_ulonglong * 6),
        ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class StartupInfo(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR), ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD), ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p), ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE), ("hStdError", wintypes.HANDLE),
    ]


class StartupInfoEx(ctypes.Structure):
    _fields_ = [("startup", StartupInfo), ("attributes", ctypes.c_void_p)]


class ProcessInformation(ctypes.Structure):
    _fields_ = [
        ("process", wintypes.HANDLE), ("thread", wintypes.HANDLE),
        ("pid", wintypes.DWORD), ("thread_id", wintypes.DWORD),
    ]


class WindowsLauncher(psutil.Process):
    def __init__(self, info):
        super().__init__(info.pid)
        self._handle = info.process

    def poll(self):
        if _winapi.WaitForSingleObject(self._handle, 0) == _winapi.WAIT_TIMEOUT:
            return None
        return _winapi.GetExitCodeProcess(self._handle)

    def wait(self, timeout=None):
        milliseconds = _winapi.INFINITE if timeout is None else round(timeout * 1000)
        if _winapi.WaitForSingleObject(self._handle, milliseconds) == _winapi.WAIT_TIMEOUT:
            raise subprocess.TimeoutExpired(self.pid, timeout)
        return _winapi.GetExitCodeProcess(self._handle)


def create_windows_process(kernel, job, command, cwd, env, stdout):
    extended_startupinfo_present = 0x00080000
    create_unicode_environment = 0x00000400
    proc_thread_attribute_handle_list = 0x00020002
    proc_thread_attribute_job_list = 0x0002000D
    startup_use_std_handles = 0x00000100
    kernel.InitializeProcThreadAttributeList.argtypes = (
        ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.c_size_t),
    )
    kernel.InitializeProcThreadAttributeList.restype = wintypes.BOOL
    kernel.UpdateProcThreadAttribute.argtypes = (
        ctypes.c_void_p, wintypes.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t,
        ctypes.c_void_p, ctypes.c_void_p,
    )
    kernel.UpdateProcThreadAttribute.restype = wintypes.BOOL
    kernel.DeleteProcThreadAttributeList.argtypes = (ctypes.c_void_p,)
    kernel.DeleteProcThreadAttributeList.restype = None
    kernel.CreateProcessW.argtypes = (
        wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL,
        wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR,
        ctypes.POINTER(StartupInfoEx), ctypes.POINTER(ProcessInformation),
    )
    kernel.CreateProcessW.restype = wintypes.BOOL

    with ExitStack() as stack:
        devnull = stack.enter_context(open(os.devnull, "rb"))
        parent = _winapi.GetCurrentProcess()
        handles = []
        for stream in (devnull, stdout):
            handle = _winapi.DuplicateHandle(parent, msvcrt.get_osfhandle(stream.fileno()),
                                             parent, 0, True, _winapi.DUPLICATE_SAME_ACCESS)
            stack.callback(_winapi.CloseHandle, handle)
            handles.append(handle)

        size = ctypes.c_size_t()
        # The first call intentionally fails and reports the allocation size.
        kernel.InitializeProcThreadAttributeList(None, 2, 0, ctypes.byref(size))
        attributes = ctypes.create_string_buffer(size.value)
        if not kernel.InitializeProcThreadAttributeList(attributes, 2, 0, ctypes.byref(size)):
            raise ctypes.WinError(ctypes.get_last_error())
        stack.callback(kernel.DeleteProcThreadAttributeList, attributes)

        inherited = (wintypes.HANDLE * len(handles))(*handles)
        jobs = (wintypes.HANDLE * 1)(job)
        for attribute, values in ((proc_thread_attribute_handle_list, inherited),
                                  (proc_thread_attribute_job_list, jobs)):
            if not kernel.UpdateProcThreadAttribute(attributes, 0, attribute, values,
                                                    ctypes.sizeof(values), None, None):
                raise ctypes.WinError(ctypes.get_last_error())

        startup = StartupInfoEx()
        startup.startup.cb = ctypes.sizeof(startup)
        startup.startup.dwFlags = startup_use_std_handles
        startup.startup.hStdInput, startup.startup.hStdOutput = handles
        startup.startup.hStdError = startup.startup.hStdOutput
        startup.attributes = ctypes.addressof(attributes)
        info = ProcessInformation()
        command_line = ctypes.create_unicode_buffer(subprocess.list2cmdline(command))
        environment = ctypes.create_unicode_buffer(
            "".join(f"{key}={env[key]}\0" for key in sorted(env, key=str.upper)) + "\0"
        )
        flags = extended_startupinfo_present | create_unicode_environment | subprocess.CREATE_NO_WINDOW
        if not kernel.CreateProcessW(command[0], command_line, None, None, True, flags, environment,
                                     os.fspath(cwd), ctypes.byref(startup), ctypes.byref(info)):
            raise ctypes.WinError(ctypes.get_last_error())
        return info


@contextmanager
def launch_in_windows_job(command, cwd, env, stdout):
    kill_on_job_close = 0x00002000
    extended_limit_information = 9
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = (ctypes.c_void_p, wintypes.LPCWSTR)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)
    kernel.SetInformationJobObject.restype = wintypes.BOOL

    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    info = None
    try:
        limits = ExtendedJobLimits()
        limits.BasicLimitInformation.LimitFlags = kill_on_job_close
        if not kernel.SetInformationJobObject(job, extended_limit_information, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise ctypes.WinError(ctypes.get_last_error())
        info = create_windows_process(kernel, job, command, cwd, env, stdout)
        _winapi.CloseHandle(info.thread)
        yield WindowsLauncher(info)
    finally:
        _winapi.CloseHandle(job)
        if info is not None:
            try:
                if _winapi.WaitForSingleObject(info.process, 10_000) == _winapi.WAIT_TIMEOUT:
                    raise subprocess.TimeoutExpired(command, 10)
            finally:
                _winapi.CloseHandle(info.process)


@contextmanager
def launch_owned_process(command, *, cwd, env, stdout):
    if os.name == "nt":
        with launch_in_windows_job(command, cwd, env, stdout) as launcher:
            yield launcher
        return

    launcher = psutil.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=stdout,
                            stderr=subprocess.STDOUT, start_new_session=True)
    try:
        yield launcher
    finally:
        with suppress(ProcessLookupError):
            os.killpg(launcher.pid, signal.SIGKILL)
        launcher.wait(timeout=10)

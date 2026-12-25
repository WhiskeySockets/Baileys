"""Process and machine counters on macOS, without starting other processes."""
import ctypes, time

libc = ctypes.CDLL(None, use_errno=True)


class Usage(ctypes.Structure):  # rusage_info_v4
    _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [(k, ctypes.c_uint64) for k in (
        "user_time system_time pkg_idle_wkups interrupt_wkups pageins wired_size resident_size phys_footprint "
        "start_abstime exit_abstime child_user_time child_system_time child_pkg_idle_wkups child_interrupt_wkups "
        "child_pageins child_elapsed_abstime diskio_bytesread diskio_byteswritten qos_default qos_maintenance "
        "qos_background qos_utility qos_legacy qos_user_initiated qos_user_interactive billed_system_time "
        "serviced_system_time logical_writes lifetime_max_phys_footprint instructions cycles billed_energy "
        "serviced_energy interval_max_phys_footprint runnable_time").split()]


class Timebase(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]


_tb = Timebase()
libc.mach_timebase_info(ctypes.byref(_tb))
TICK = _tb.numer / _tb.denom / 1e6  # ms per mach unit


def usage(pid):
    u = Usage()
    if libc.proc_pid_rusage(pid, 4, ctypes.byref(u)):
        return None
    return {"cpuMs": (u.user_time + u.system_time) * TICK, "userMs": u.user_time * TICK, "systemMs": u.system_time * TICK,
            "rssMB": u.resident_size / 1048576, "footprintMB": u.phys_footprint / 1048576,
            "peakFootprintMB": u.lifetime_max_phys_footprint / 1048576, "instructions": u.instructions, "cycles": u.cycles,
            "wakeups": u.interrupt_wkups, "runnableMs": u.runnable_time * TICK}


def sysctl(name, kind=ctypes.c_int):
    v, n = kind(), ctypes.c_size_t(ctypes.sizeof(kind))
    if libc.sysctlbyname(name.encode(), ctypes.byref(v), ctypes.byref(n), None, 0):
        return None
    return v


class Swap(ctypes.Structure):
    _fields_ = [("total", ctypes.c_uint64), ("avail", ctypes.c_uint64), ("used", ctypes.c_uint64), ("page", ctypes.c_uint32), ("enc", ctypes.c_int)]


def memory():
    """free: percent of memory the system still calls available; pressure: 1 normal, 2 warning, 4 critical."""
    level, pressure, swap = sysctl("kern.memorystatus_level"), sysctl("kern.memorystatus_vm_pressure_level"), sysctl("vm.swapusage", Swap)
    return {"freePct": level.value if level else -1, "pressure": pressure.value if pressure else -1, "swapMB": swap.used / 1048576 if swap else -1}


_host = libc.mach_host_self()


def machine_cpu():
    """Busy and total CPU time of all cores, in seconds since start."""
    a, n = (ctypes.c_uint32 * 4)(), ctypes.c_uint32(4)
    libc.host_statistics(_host, 3, ctypes.byref(a), ctypes.byref(n))
    user, system, idle, nice = list(a)
    return (user + system + nice) / 100, (user + system + nice + idle) / 100


def cores():
    v = lambda k: (sysctl(k) or ctypes.c_int(0)).value
    return {"logical": v("hw.logicalcpu"), "performance": v("hw.perflevel0.logicalcpu"), "efficiency": v("hw.perflevel1.logicalcpu")}


def busy_cores(seconds=2.0):
    a = machine_cpu(); t = time.time(); time.sleep(seconds)
    b = machine_cpu()
    return (b[0] - a[0]) / (time.time() - t)


if __name__ == "__main__":
    import os
    print(cores(), memory(), busy_cores(1), usage(os.getpid()))

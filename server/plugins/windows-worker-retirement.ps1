$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;

public static class SwitchboardProcessProbe {
    private const uint QueryLimitedInformation = 0x1000;
    private const uint Synchronize = 0x00100000;
    private const int InvalidParameter = 87;
    private const uint WaitSignaled = 0;
    private const int SystemTimeOfDayInformation = 3;
    private const int SystemBootEnvironmentInformation = 90;
    private const int ProcessMembershipInformation = 109;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
    [DllImport("kernel32.dll")]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool K32EnumProcesses([Out] uint[] pids, uint bytes, out uint usedBytes);
    [DllImport("ntdll.dll")]
    private static extern int NtQuerySystemInformation(int informationClass, [Out] byte[] buffer, uint size, out uint used);
    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process, int informationClass, out uint silo, uint size, out uint used);

    private static bool InHostSilo(IntPtr process) {
        uint silo, used;
        // A regular Windows job can still have host visibility. Reject
        // server silos, and reject kernels that cannot return membership.
        return NtQueryInformationProcess(process, ProcessMembershipInformation, out silo, sizeof(uint), out used) == 0 &&
            used == sizeof(uint) && silo == 0;
    }

    private static bool TryCreationTime(IntPtr process, out long created) {
        long exited, kernel, user;
        return GetProcessTimes(process, out created, out exited, out kernel, out user) && created > 0;
    }

    private static string BootContext() {
        var bootEnvironment = new byte[32];
        var timeOfDay = new byte[48];
        uint used;
        if (NtQuerySystemInformation(SystemBootEnvironmentInformation, bootEnvironment, (uint)bootEnvironment.Length, out used) != 0 ||
            used < 16 || used > bootEnvironment.Length ||
            NtQuerySystemInformation(SystemTimeOfDayInformation, timeOfDay, (uint)timeOfDay.Length, out used) != 0 ||
            used < 8 || used > timeOfDay.Length) return null;
        var loaderBytes = new byte[16];
        Array.Copy(bootEnvironment, loaderBytes, loaderBytes.Length);
        var loader = new Guid(loaderBytes);
        long bootTime = BitConverter.ToInt64(timeOfDay, 0);
        Guid machine;
        using (var registry = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
        using (var crypto = registry.OpenSubKey(@"SOFTWARE\Microsoft\Cryptography")) {
            if (crypto == null || !Guid.TryParse(crypto.GetValue("MachineGuid") as string, out machine)) return null;
        }
        // A loader entry can repeat across boots. Include the kernel boot
        // time and machine context, and require equality on both invocations.
        if (loader == Guid.Empty || machine == Guid.Empty || bootTime <= 0) return null;
        using (var sha = SHA256.Create()) {
            var input = loader.ToString("D") + ":" + machine.ToString("D") + ":" +
                bootTime.ToString(CultureInfo.InvariantCulture);
            return BitConverter.ToString(sha.ComputeHash(Encoding.ASCII.GetBytes(input))).Replace("-", "").ToLowerInvariant();
        }
    }

    private static bool SnapshotExcludes(uint self, uint previous) {
        for (int length = 1024; length <= 65536; length *= 2) {
            var pids = new uint[length];
            uint used;
            uint bytes = (uint)(length * sizeof(uint));
            if (!K32EnumProcesses(pids, bytes, out used) || used > bytes || used % sizeof(uint) != 0) return false;
            if (used == bytes) continue;
            int count = (int)(used / sizeof(uint));
            return Array.IndexOf(pids, self, 0, count) >= 0 && Array.IndexOf(pids, previous, 0, count) < 0;
        }
        return false;
    }

    public static string Run(uint self, uint previous, string expectedBoot, long expectedCreation) {
        if (self == 0 || !InHostSilo(GetCurrentProcess())) return null;
        IntPtr current = OpenProcess(QueryLimitedInformation, false, self);
        if (current == IntPtr.Zero) return null;
        long created;
        try {
            if (!InHostSilo(current) || !TryCreationTime(current, out created)) return null;
        } finally {
            CloseHandle(current);
        }
        string boot = BootContext();
        if (boot == null) return null;
        if (previous == 0) return boot + " " + created.ToString(CultureInfo.InvariantCulture);
        if (previous == self || expectedCreation <= 0 ||
            !String.Equals(expectedBoot, boot, StringComparison.Ordinal)) return null;

        IntPtr old = OpenProcess(QueryLimitedInformation | Synchronize, false, previous);
        if (old == IntPtr.Zero) {
            // Only a missing PID corroborated by a complete host process
            // snapshot is evidence. Access denied is never an absence.
            return Marshal.GetLastWin32Error() == InvalidParameter && SnapshotExcludes(self, previous) ? "retired" : null;
        }
        try {
            // A recycled PID is deliberately inconclusive.
            long oldCreation;
            return TryCreationTime(old, out oldCreation) && oldCreation == expectedCreation &&
                WaitForSingleObject(old, 0) == WaitSignaled ? "retired" : null;
        } finally {
            CloseHandle(old);
        }
    }
}
'@
[SwitchboardProcessProbe]::Run(
    [uint32]$env:SWITCHBOARD_PROCESS_PROBE_SELF,
    [uint32]$env:SWITCHBOARD_PROCESS_PROBE_PREVIOUS,
    $env:SWITCHBOARD_PROCESS_PROBE_BOOT,
    [long]$env:SWITCHBOARD_PROCESS_PROBE_CREATED
)

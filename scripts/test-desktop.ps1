param([string]$NodePath, [string]$LogPath, [switch]$VerifyDesktop)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class TestDesktop {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Startup { public int size; public string reserved, desktop, title; public int x,y,width,height,charsX,charsY,fill,flags; public short show,reservedSize; public IntPtr reservedData,input,output,error; }
    [StructLayout(LayoutKind.Sequential)]
    struct Child { public IntPtr process, thread; public int pid, tid; }
    [DllImport("user32", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr security);
    [DllImport("user32")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string application, StringBuilder arguments, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out Child child);
    [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32")] static extern uint GetCurrentThreadId();
    [DllImport("user32")] static extern IntPtr GetThreadDesktop(uint id);
    [DllImport("user32", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder buffer, uint bytes, out uint needed);
    public static bool IsTestDesktop() {
        var name = new StringBuilder(256);
        uint needed;
        return GetUserObjectInformation(GetThreadDesktop(GetCurrentThreadId()), 2, name, 512, out needed)
            && System.Text.RegularExpressions.Regex.IsMatch(name.ToString(), @"^VSCPost-[0-9a-f]{32}$");
    }
    public static int Run(string node, string runner, string log) {
        string name = "VSCPost-" + Guid.NewGuid().ToString("N");
        IntPtr desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, 0x01ff, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw new Win32Exception();
        try {
            var startup = new Startup { size=Marshal.SizeOf(typeof(Startup)), desktop=name };
            var args = new StringBuilder("\""+node+"\" \""+runner+"\" --isolated \""+log+"\"");
            Child child;
            if (!CreateProcess(node,args,IntPtr.Zero,IntPtr.Zero,false,0x08000000,IntPtr.Zero,null,ref startup,out child)) throw new Win32Exception();
            try {
                if (WaitForSingleObject(child.process,0xffffffff)!=0) throw new Win32Exception();
                int code; if (!GetExitCodeProcess(child.process,out code)) throw new Win32Exception();
                return code;
            } finally { CloseHandle(child.thread); CloseHandle(child.process); }
        } finally { CloseDesktop(desktop); }
    }
}
"@
if ($VerifyDesktop) {
    if ([TestDesktop]::IsTestDesktop()) { exit 0 }
    exit 1
}
$runner = Join-Path $PSScriptRoot 'test-host.cjs'
exit [TestDesktop]::Run($NodePath, $runner, $LogPath)

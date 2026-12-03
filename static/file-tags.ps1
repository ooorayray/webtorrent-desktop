# Reads and writes Windows file tags (the System.Keywords property, shown as
# "Tags" in Explorer) through the Windows property system. Used by
# src/renderer/lib/file-tags.js, which copies this script out of the app
# bundle to run it.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File file-tags.ps1 <job.json>
#
# job.json: {
#   "probe": [".torrent", ".mkv"],       file extensions to look up
#   "files": [{ "path": "C:\\a.torrent", "add": ["x"], "remove": ["y"] }]
# }
# Prints JSON: {
#   "handlers": { ".torrent": "filemeta" | "none" | "<other handler CLSID>" },
#   "files": [{ "path", "ok", "error", "tags", "contentChanged" }]
# }

param([Parameter(Mandatory = $true)][string]$JobFile)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

$FileMetaClsid = '{D06391EE-2FEB-419B-9667-AD160D0849F3}'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class WebTorrentFileTags {
  [StructLayout(LayoutKind.Sequential)]
  public struct PROPERTYKEY { public Guid fmtid; public uint pid; }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROPVARIANT {
    public ushort vt; public ushort r1; public ushort r2; public ushort r3;
    public IntPtr p1; public IntPtr p2;
  }

  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"),
   InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    [PreserveSig] int GetCount(out uint count);
    [PreserveSig] int GetAt(uint index, out PROPERTYKEY key);
    [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT value);
    [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT value);
    [PreserveSig] int Commit();
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHGetPropertyStoreFromParsingName(
    string path, IntPtr bindCtx, int flags, ref Guid riid, out IPropertyStore store);

  [DllImport("propsys.dll", CharSet = CharSet.Unicode)]
  static extern int InitPropVariantFromStringVector(
    [In, MarshalAs(UnmanagedType.LPArray, ArraySubType = UnmanagedType.LPWStr)] string[] strings,
    uint count, out PROPVARIANT value);

  [DllImport("propsys.dll")]
  static extern int PropVariantToStringVectorAlloc(
    ref PROPVARIANT value, out IntPtr strings, out uint count);

  [DllImport("ole32.dll")]
  static extern int PropVariantClear(ref PROPVARIANT value);

  const int GPS_DEFAULT = 0;
  const int GPS_READWRITE = 2;
  static Guid IID_IPropertyStore = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
  static PROPERTYKEY Keywords = new PROPERTYKEY {
    fmtid = new Guid("F29F85E0-4FF9-1068-AB91-08002B27B3D9"), pid = 5
  };

  static IPropertyStore Open(string path, int flags) {
    IPropertyStore store;
    Guid iid = IID_IPropertyStore;
    Marshal.ThrowExceptionForHR(SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, flags, ref iid, out store));
    return store;
  }

  static string[] GetKeywords(IPropertyStore store) {
    PROPVARIANT value;
    PROPERTYKEY key = Keywords;
    Marshal.ThrowExceptionForHR(store.GetValue(ref key, out value));
    try {
      if (value.vt == 0) return new string[0];
      IntPtr array; uint count;
      Marshal.ThrowExceptionForHR(PropVariantToStringVectorAlloc(ref value, out array, out count));
      string[] result = new string[count];
      for (int i = 0; i < count; i++) {
        IntPtr s = Marshal.ReadIntPtr(array, i * IntPtr.Size);
        result[i] = Marshal.PtrToStringUni(s);
        Marshal.FreeCoTaskMem(s);
      }
      Marshal.FreeCoTaskMem(array);
      return result;
    } finally {
      PropVariantClear(ref value);
    }
  }

  public static string[] Read(string path) {
    IPropertyStore store = Open(path, GPS_DEFAULT);
    try { return GetKeywords(store); } finally { Marshal.ReleaseComObject(store); }
  }

  public static string[] Write(string path, string[] tags) {
    IPropertyStore store = Open(path, GPS_READWRITE);
    try {
      PROPVARIANT value;
      Marshal.ThrowExceptionForHR(InitPropVariantFromStringVector(tags, (uint)tags.Length, out value));
      try {
        PROPERTYKEY key = Keywords;
        Marshal.ThrowExceptionForHR(store.SetValue(ref key, ref value));
        Marshal.ThrowExceptionForHR(store.Commit());
      } finally {
        PropVariantClear(ref value);
      }
    } finally {
      Marshal.ReleaseComObject(store);
    }
    return Read(path);
  }
}
'@

function Get-Handler([string]$ext) {
  $key = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\PropertySystem\PropertyHandlers\$ext"
  $value = (Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).'(default)'
  if (-not $value) { return 'none' }
  if ($value -eq $FileMetaClsid) {
    # File Meta wrapping another handler: writes may still go into the file
    $chained = (Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue).Chained
    if ($chained) { return 'filemeta-chained' }
    return 'filemeta'
  }
  return $value
}

$job = Get-Content -LiteralPath $JobFile -Raw -Encoding UTF8 | ConvertFrom-Json
$out = @{ handlers = @{}; files = @() }

foreach ($ext in @($job.probe)) {
  if ($ext) { $out.handlers[$ext] = Get-Handler $ext }
}

foreach ($f in @($job.files)) {
  if (-not $f) { continue }
  $result = @{ path = $f.path; ok = $false }
  try {
    $ext = [IO.Path]::GetExtension($f.path).ToLowerInvariant()
    # Safety: only ever write through File Meta's own handler, which stores
    # tags in an alternate data stream and leaves the file contents alone
    if ((Get-Handler $ext) -ne 'filemeta') { throw "File Meta does not handle $ext files" }

    $sizeBefore = (Get-Item -LiteralPath $f.path).Length
    $current = [WebTorrentFileTags]::Read($f.path)
    $remove = @($f.remove | Where-Object { $_ } | ForEach-Object { $_.ToLowerInvariant() })
    $add = @($f.add | Where-Object { $_ })
    $tags = New-Object System.Collections.Generic.List[string]
    foreach ($t in @($current)) {
      if (-not $t) { continue }
      if ($remove -contains $t.ToLowerInvariant()) { continue }
      # Added tags win, so renaming "foo" to "Foo" changes the spelling
      if ($add | Where-Object { $_ -ieq $t }) { continue }
      if (-not ($tags | Where-Object { $_ -ieq $t })) { $tags.Add($t) }
    }
    foreach ($t in $add) {
      if (-not ($tags | Where-Object { $_ -ieq $t })) { $tags.Add($t) }
    }
    $result.tags = [WebTorrentFileTags]::Write($f.path, $tags.ToArray())
    $result.contentChanged = ((Get-Item -LiteralPath $f.path).Length -ne $sizeBefore)
    $result.ok = $true
  } catch {
    $result.error = $_.Exception.Message
  }
  $out.files += $result
}

$out | ConvertTo-Json -Depth 5 -Compress

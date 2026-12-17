// Handles only Builder's fixed baseline and pinned historical names. Never sweeps
// the cache, follows a link, or uses a command-line path for deletion.
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

internal static class InstallerCache {
  const string AppId = "1c4c3c3b-65d2-57e6-92a1-06ac43f43bab";
  const string Receipt = @"Software\VoxCue\InstallerCache";
  static readonly byte[] Scope = Encoding.UTF8.GetBytes("VoxCue NSIS installer v1");

  [StructLayout(LayoutKind.Sequential)]
  struct FileInfo {
    public uint Attributes, CreatedLow, CreatedHigh, AccessLow, AccessHigh, WrittenLow, WrittenHigh;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security,
    uint creation, uint attributes, IntPtr template);
  [DllImport("kernel32.dll")]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
  [DllImport("kernel32.dll")]
  static extern bool SetFileInformationByHandle(SafeFileHandle file, int type, ref int disposition, int size);

  static bool Absent() {
    foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
      foreach (var hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        using (var root = RegistryKey.OpenBaseKey(hive, view))
          foreach (var key in new[] { @"Software\" + AppId,
              @"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + AppId })
            using (var registration = root.OpenSubKey(key))
              if (registration != null) return false;
    return true;
  }
  static string Identity(SafeFileHandle handle) {
    FileInfo info;
    if (!GetFileInformationByHandle(handle, out info)) throw new IOException();
    if ((info.Attributes & 0x410) != 0 || info.Links != 1 || (info.IndexLow | info.IndexHigh) == 0)
      return null;
    return String.Join("/", info.Volume, info.IndexHigh, info.IndexLow, info.CreatedHigh,
      info.CreatedLow, info.SizeHigh, info.SizeLow);
  }
  static string Digest(Stream input) {
    using (var hash = SHA256.Create())
      return BitConverter.ToString(hash.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
  }
  static System.Collections.Generic.Dictionary<string, string> History(Version current) {
    var history = new System.Collections.Generic.Dictionary<string, string>();
    using (var stream = typeof(InstallerCache).Assembly.GetManifestResourceStream("installer-history.txt"))
    using (var reader = new StreamReader(stream)) {
      string row;
      while ((row = reader.ReadLine()) != null) {
        var fields = row.Split(' ');
        // Uninstall has no replacement version. The fixed history contains
        // only past builds and both registration views must still be absent.
        if (fields.Length == 2 && (current == null || new Version(fields[0]) < current))
          history.Add("VoxCue-Setup-" + new Version(fields[0]) + "-x64.exe", fields[1]);
      }
    }
    return history;
  }
  internal static string Check(string root, string source, string receipt, Version store, Func<bool> absent,
      Action pendingBusy = null) {
    var directory = new DirectoryInfo(Path.Combine(root, "voxcue-updater"));
    for (var parent = directory; parent != null; parent = parent.Parent)
      if (!parent.Exists || (parent.Attributes & FileAttributes.ReparsePoint) != 0) return null;
    if (source == null && !absent()) return null;
    var history = History(store);
    var pending = new DirectoryInfo(Path.Combine(directory.FullName, "pending"));
    if (source == null && pending.Exists && (pending.Attributes & FileAttributes.ReparsePoint) == 0) {
      foreach (var entry in history) {
        var legacy = Path.Combine(pending.FullName, entry.Key);
        try {
          if (File.Exists(legacy)) CheckFile(legacy, null, null, hash => hash == entry.Value, absent);
        } catch (IOException) {
          // Finish independent files and the baseline receipt before requesting a retry.
          if (pendingBusy != null) pendingBusy();
        }
      }
    }
    return CheckFile(Path.Combine(directory.FullName, "installer.exe"), source, receipt, history.ContainsValue, absent);
  }
  static string CheckFile(string file, string source, string receipt, Func<string, bool> historical, Func<bool> absent) {
    // OPEN_EXISTING, OPEN_REPARSE_POINT. No writer, rename or replacement is
    // allowed while hashing. Delete through that same handle, never by name.
    using (var handle = CreateFile(file, source == null ? 0x80010000u : 0x80000000u,
        1, IntPtr.Zero, 3, 0x00200000, IntPtr.Zero)) {
      if (handle.IsInvalid) {
        int error = Marshal.GetLastWin32Error();
        if (error == 2 || error == 3) return null;
        throw new IOException();
      }
      string id = Identity(handle);
      if (id == null) return null;
      using (var input = new FileStream(handle, FileAccess.Read)) {
        string digest = Digest(input);
        string value = id + "/" + digest;
        if (source != null) {
          using (var setup = File.OpenRead(source))
            return setup.Length == input.Length && Digest(setup) == digest ? value : null;
        }
        if (receipt != value && !(receipt == null && historical(digest))) return null;
        if (id != Identity(handle) || !absent()) return null;
        int remove = 1;
        if (!SetFileInformationByHandle(handle, 4, ref remove, 4)) throw new IOException();
        return value;
      }
    }
  }
  static int Main(string[] args) {
    try {
      var root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
      if (!Path.IsPathRooted(root)) return 1;
      if (args.Length == 2 && args[0] == "record") {
        if (Absent()) return 1;
        var proof = Check(root, args[1], null, null, Absent);
        if (proof == null) return 1;
        using (var key = Registry.CurrentUser.CreateSubKey(Receipt))
          key.SetValue("Identity", ProtectedData.Protect(Encoding.UTF8.GetBytes(proof), Scope, DataProtectionScope.CurrentUser));
      } else {
        Version store = null;
        if (args.Length == 2 && args[0] == "store") store = new Version(args[1]);
        else if (args.Length != 1 || args[0] != "remove") return 1;
        using (var key = Registry.CurrentUser.OpenSubKey(Receipt, true)) {
          var bytes = key == null ? null : key.GetValue("Identity") as byte[];
          var proof = bytes == null ? null : Encoding.UTF8.GetString(
            ProtectedData.Unprotect(bytes, Scope, DataProtectionScope.CurrentUser));
          bool retry = false;
          if (Check(root, null, proof, store, Absent, () => retry = true) != null && proof != null)
            key.DeleteValue("Identity");
          if (retry) return 1;
        }
      }
      return 0;
    } catch { return 1; } // A busy or unverifiable baseline remains untouched.
  }
}

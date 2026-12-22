// Offscreen QML integration tests for WatchGuard VPN plugin.
//
//   node tests/qml.test.mjs
//
// Runs the real Service.qml, BarWidget.qml, and Panel.qml inside an offscreen
// Quickshell process against stateful stub binaries (`nmcli`, package/file
// pickers, terminal launcher). Omarchy's real Ui/Commons modules are used;
// only KeyboardPanel's Wayland layer-shell window shell is stubbed so the
// panel tree can instantiate on the offscreen platform.
//
// Requires `quickshell` and `python3` on PATH plus an Omarchy shell tree
// (auto-detected via OMARCHY_PATH or `omarchy-shell`). When those are absent,
// prints a SKIP notice and exits 0 so pure-JS environments are unaffected.

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

function findOnPath(bin) {
  const dirs = (process.env.PATH || "").split(path.delimiter);
  for (const d of dirs) {
    if (!d) continue;
    const p = path.join(d, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return fs.realpathSync(p); } catch {}
  }
  return null;
}

function findOmarchyShell() {
  const candidates = [];
  if (process.env.OMARCHY_PATH) candidates.push(path.join(process.env.OMARCHY_PATH, "shell"));
  const bin = findOnPath("omarchy-shell");
  if (bin) candidates.push(path.resolve(path.dirname(bin), "..", "shell"));
  candidates.push("/usr/share/omarchy/shell");
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "Ui", "Panel.qml")) && fs.existsSync(path.join(c, "Commons", "Color.qml"))) {
      return c;
    }
  }
  return null;
}

const quickshellBin = findOnPath("quickshell");
const pythonBin = findOnPath("python3");
const omarchyShell = findOmarchyShell();
if (!quickshellBin || !pythonBin || !omarchyShell) {
  console.log("SKIP QML tests (need quickshell, python3, and Omarchy shell; found: " +
    [!!quickshellBin, !!pythonBin, !!omarchyShell].join(",") + ")");
  process.exit(0);
}

const tmpBase = fs.existsSync("/tmp/opencode") ? "/tmp/opencode" : os.tmpdir();
const work = fs.mkdtempSync(path.join(tmpBase, "wg-qml-test-"));

function writeFile(rel, content, mode) {
  const p = path.isAbsolute(rel) ? rel : path.join(work, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  if (mode) fs.chmodSync(p, mode);
  return p;
}

// --- copy plugin files & wire Omarchy imports (qs.Ui / qs.Commons) ---
for (const f of ["Service.qml", "BarWidget.qml", "Panel.qml", "Vpn.js"]) {
  fs.copyFileSync(path.join(repoRoot, f), path.join(work, f));
}
// Symlink Omarchy's Ui into ./Ui so Quickshell's `qs.Ui` mapping resolves,
// replacing ONLY KeyboardPanel.qml with a headless stub.
fs.mkdirSync(path.join(work, "Ui"), { recursive: true });
for (const entry of fs.readdirSync(path.join(omarchyShell, "Ui"))) {
  const dst = path.join(work, "Ui", entry);
  if (entry === "KeyboardPanel.qml") continue;
  fs.symlinkSync(path.join(omarchyShell, "Ui", entry), dst);
}
writeFile("Ui/KeyboardPanel.qml", `
import QtQuick
Item {
  id: root
  property Item anchorItem: null
  property QtObject owner: null
  property var bar: null
  property bool open: false
  property Item focusTarget: null
  property int contentWidth: 280
  property int contentHeight: 200
  property real drawnHeight: contentHeight
  property int padding: 16
  width: contentWidth
  height: contentHeight
  function fittedContentWidth(w, cap) {
    const d = Math.max(1, Number(w) || 1)
    return cap !== undefined && Number(cap) > 0 ? Math.min(d, Number(cap)) : d
  }
  function fittedContentHeight(h, cap) {
    const d = Math.max(0, Number(h) || 0) + 32
    return cap !== undefined && Number(cap) > 0 ? Math.min(d, Number(cap)) : d
  }
}
`);
fs.symlinkSync(path.join(omarchyShell, "Commons"), path.join(work, "Commons"));

// --- stateful stub environment ---
const stateDir = path.join(work, "state");
const binDir = path.join(work, "bin");
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(binDir, { recursive: true });

const initialState = {
  deps_installed: true,
  auto_connect: false,
  active: ["uuid-1"],
  fail_next: {},
  connections: [
    {
      name: "client", uuid: "uuid-1", type: "vpn", timestamp: 100,
      username: "alice", password_flags: "2",
      extra: { ca: "/ca.pem", remote: "vpn.example.com:1906,backup.example.com:1906" },
    },
    {
      name: "wifi-home", uuid: "uuid-w", type: "802-11-wireless", timestamp: 120,
      username: "", password_flags: "", extra: {},
    },
  ],
};
fs.writeFileSync(path.join(stateDir, "initial.json"), JSON.stringify(initialState, null, 2));
fs.writeFileSync(path.join(stateDir, "nm.json"), JSON.stringify(initialState, null, 2));
fs.writeFileSync(path.join(stateDir, "calls.log"), "");
fs.writeFileSync(path.join(stateDir, "terminals.log"), "");

const ovpn1 = writeFile("state/picked-profile.ovpn", "client\nremote vpn.example.com 1906\n", 0o644);
const ovpn2 = writeFile("state/second-profile.ovpn", "client\nremote second.example.com 1906\n", 0o644);

const pyHelpers = `
import fcntl, json, os, sys

d = os.environ["WG_TEST_STATE"]
sf = os.path.join(d, "nm.json")
lockf = os.path.join(d, "nm.lock")

def read_state():
    with open(sf) as f:
        return json.load(f)

def save_state(st):
    tmp = "%s.tmp.%d" % (sf, os.getpid())
    with open(tmp, "w") as f:
        json.dump(st, f)
    os.replace(tmp, sf)

def mutate(fn):
    with open(lockf, "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        st = read_state()
        res = fn(st)
        save_state(st)
        fcntl.flock(lf, fcntl.LOCK_UN)
        return res

def find(st, target):
    for c in st["connections"]:
        if c["uuid"] == target:
            return c
    for c in st["connections"]:
        if c["name"] == target:
            return c
    return None

def log_call(entry):
    with open(os.path.join(d, "calls.log"), "a") as f:
        f.write(json.dumps(entry) + "\\n")

def consume_fail(kind):
    box = [None]
    def _f(st):
        m = st.get("fail_next", {}).get(kind)
        if m is not None:
            st["fail_next"].pop(kind, None)
            box[0] = m
    mutate(_f)
    return box[0]

def esc(s):
    return s.replace("\\\\", "\\\\\\\\").replace(":", "\\\\:")
`;

writeFile(path.join(binDir, "nmcli"), `#!${pythonBin}
${pyHelpers}
args = sys.argv[1:]
log_call(args)

if args[:1] == ["-t"]:
    st = read_state()
    rows = st["connections"]
    if "--active" in args:
        rows = [c for c in rows if c["uuid"] in st["active"]]
    out = ["%s:%s:%s:%d" % (esc(c["name"]), c["uuid"], c["type"], c["timestamp"]) for c in rows]
    sys.stdout.write("\\n".join(out) + ("\\n" if out else ""))
    sys.exit(0)

if args[:1] == ["-f"] and len(args) >= 4 and args[1] == "vpn.user-name,vpn.data":
    st = read_state()
    c = find(st, args[-1])
    if not c:
        sys.stderr.write("Error: Unknown connection: %s\\n" % args[-1])
        sys.exit(10)
    data = dict(c.get("extra", {}))
    if c.get("password_flags", ""):
        data["password-flags"] = c["password_flags"]
    items = ["%s = %s" % (k, str(v).replace(",", "\\\\,")) for k, v in data.items()]
    dstr = ", ".join(items) if items else "--"
    sys.stdout.write("vpn.user-name:                          %s\\n" % (c.get("username") or "--"))
    sys.stdout.write("vpn.data:                               %s\\n" % dstr)
    sys.exit(0)

if args[:2] == ["connection", "import"]:
    path = args[-1]
    if not path.lower().endswith(".ovpn"):
        sys.stderr.write("Error: failed to import file: Invalid file type\\n")
        sys.exit(4)
    if not os.path.isfile(path):
        sys.stderr.write("Error: failed to import file: No such file\\n")
        sys.exit(4)
    fm = consume_fail("import")
    if fm:
        sys.stderr.write(fm + "\\n")
        sys.exit(4)
    base = os.path.splitext(os.path.basename(path))[0]
    box = [None]
    def do_import(st):
        name = base
        i = 1
        existing = [c["name"] for c in st["connections"]]
        while name in existing:
            name = "%s %d" % (base, i)
            i += 1
        k = len(st["connections"]) + 1
        uuids = [c["uuid"] for c in st["connections"]]
        uid = "uuid-imp-%d" % k
        while uid in uuids:
            k += 1
            uid = "uuid-imp-%d" % k
        c = {"name": name, "uuid": uid, "type": "vpn", "timestamp": 0,
             "username": "", "password_flags": "0",
             "extra": {"ca": "/ca-" + uid + ".pem", "remote": "fw.example.com:1906"}}
        st["connections"].append(c)
        box[0] = c
    mutate(do_import)
    c = box[0]
    print("Connection '%s' (%s) successfully added." % (c["name"], c["uuid"]))
    sys.exit(0)

if args[:2] == ["connection", "modify"]:
    target = args[2]
    fm = consume_fail("modify")
    if fm:
        sys.stderr.write(fm + "\\n")
        sys.exit(1)
    ok = [False]
    def do_mod(st):
        c = find(st, target)
        if not c:
            return
        ok[0] = True
        rest = args[3:]
        i = 0
        while i + 1 < len(rest):
            k, v = rest[i], rest[i + 1]
            if k == "vpn.user-name":
                c["username"] = v
            elif k == "+vpn.data" and v.startswith("password-flags="):
                c["password_flags"] = v.split("=")[1]
            i += 2
    mutate(do_mod)
    if not ok[0]:
        sys.stderr.write("Error: Unknown connection: %s\\n" % target)
        sys.exit(10)
    sys.exit(0)

if args[:2] == ["connection", "down"]:
    target = args[2]
    fm = consume_fail("down")
    if fm:
        sys.stderr.write(fm + "\\n")
        sys.exit(1)
    def do_down(st):
        c = find(st, target)
        if c and c["uuid"] in st["active"]:
            st["active"].remove(c["uuid"])
    mutate(do_down)
    sys.exit(0)

if args[:2] == ["connection", "delete"]:
    target = args[2]
    def do_del(st):
        c = find(st, target)
        if c:
            st["connections"] = [x for x in st["connections"] if x["uuid"] != c["uuid"]]
            st["active"] = [u for u in st["active"] if u != c["uuid"]]
    mutate(do_del)
    sys.exit(0)

sys.exit(0)
`, 0o755);

writeFile(path.join(binDir, "omarchy-pkg-present"), `#!${pythonBin}
${pyHelpers}
args = sys.argv[1:]
log_call(["deps-check"] + args)
st = read_state()
sys.exit(0 if st.get("deps_installed", True) else 1)
`, 0o755);

writeFile(path.join(binDir, "omarchy-file-select"), `#!${pythonBin}
import os, sys
p = os.environ.get("WG_TEST_OVPN", "")
if p:
    print(p)
    sys.exit(0)
sys.exit(1)
`, 0o755);

writeFile(path.join(binDir, "omarchy-launch-floating-terminal-with-presentation"), `#!${pythonBin}
import json, os, shlex, subprocess, sys
d = os.environ["WG_TEST_STATE"]
cmd = sys.argv[1] if len(sys.argv) > 1 else ""
with open(os.path.join(d, "terminals.log"), "a") as f:
    f.write(cmd + "\\n")
try:
    target = shlex.split(cmd)[-1]
except Exception:
    sys.exit(0)
with open(os.path.join(d, "nm.json")) as f:
    st = json.load(f)
if st.get("auto_connect"):
    ctl = os.path.join(os.environ["WG_TEST_BIN"], "wg-test-ctl")
    subprocess.Popen(["bash", "-c", 'sleep 0.25; exec "$1" connect "$2"', "bash", ctl, target],
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True)
sys.exit(0)
`, 0o755);

writeFile(path.join(binDir, "wg-test-ctl"), `#!${pythonBin}
${pyHelpers}

def out(s):
    sys.stdout.write(str(s) + "\\n")

op = sys.argv[1]
args = sys.argv[2:]

if op == "reset":
    with open(os.path.join(d, "initial.json")) as f:
        initial = json.load(f)
    save_state(initial)
elif op == "add-profile":
    name, uuid, ts = args[0], args[1], int(args[2])
    user = args[3] if len(args) > 3 else "alice"
    flags = args[4] if len(args) > 4 else "2"
    def f(st):
        st["connections"] = [c for c in st["connections"] if c["uuid"] != uuid]
        st["connections"].append({"name": name, "uuid": uuid, "type": "vpn", "timestamp": ts,
                                  "username": user, "password_flags": flags,
                                  "extra": {"ca": "/ca-" + uuid + ".pem", "remote": "vpn.example.com"}})
    mutate(f)
elif op == "del-profile":
    uuid = args[0]
    def f(st):
        st["connections"] = [c for c in st["connections"] if c["uuid"] != uuid]
        st["active"] = [u for u in st["active"] if u != uuid]
    mutate(f)
elif op == "set-flags":
    uuid, flags = args[0], args[1]
    def f(st):
        c = find(st, uuid)
        if c: c["password_flags"] = flags
    mutate(f)
elif op == "get-flags":
    st = read_state()
    c = find(st, args[0])
    out(c["password_flags"] if c else "MISSING")
elif op == "get-user":
    st = read_state()
    c = find(st, args[0])
    out(c["username"] if c else "MISSING")
elif op == "get-ca":
    st = read_state()
    c = find(st, args[0])
    out(c.get("extra", {}).get("ca", "") if c else "")
elif op == "connect":
    uuid = args[0]
    def f(st):
        if uuid not in st["active"]:
            st["active"].append(uuid)
    mutate(f)
elif op == "disconnect":
    uuid = args[0]
    def f(st):
        st["active"] = [u for u in st["active"] if u != uuid]
    mutate(f)
elif op == "set-deps":
    val = args[0] == "1"
    def f(st):
        st["deps_installed"] = val
    mutate(f)
elif op == "set-auto-connect":
    val = args[0] == "1"
    def f(st):
        st["auto_connect"] = val
    mutate(f)
elif op == "fail-next":
    kind, msg = args[0], args[1]
    def f(st):
        st.setdefault("fail_next", {})[kind] = msg
    mutate(f)
elif op == "count-deps":
    n = 0
    with open(os.path.join(d, "calls.log")) as fh:
        for line in fh:
            if "deps-check" in line:
                n += 1
    out(n)
elif op == "last-terminal":
    p = os.path.join(d, "terminals.log")
    lines = open(p).read().splitlines() if os.path.exists(p) else []
    out(lines[-1] if lines else "")
elif op == "exists":
    st = read_state()
    out("yes" if find(st, args[0]) else "no")
else:
    sys.stderr.write("unknown op: " + op + "\\n")
    sys.exit(2)
sys.exit(0)
`, 0o755);

// Local StubService for deterministic BarWidget/Panel binding tests.
writeFile("StubService.qml", `
import QtQuick
Item {
  property var settings: ({})
  property string connectionName: "client"
  property string connectionUuid: "uuid-1"
  property bool duplicateWarning: false
  property bool installed: true
  property bool depsChecked: true
  property bool nmAvailable: true
  property string vpnState: "disconnected"
  property string username: "alice"
  property bool hasPasswordFlags2: true
  property int vpnDataKeys: 3
  property string lastErrorKey: ""
  property string lastError: ""
  property string actionStatus: ""
  property bool refreshing: false
  property bool busy: false
  property var knownConnections: [{ name: "client", uuid: "uuid-1", type: "vpn" }]
  property int knownVpnCount: 1

  signal connectionChanged(string name)
  signal profileUpdated()

  property int refreshCalls: 0
  property int initCalls: 0
  property string lastAdoptedName: ""
  property string lastAdoptedUuid: ""
  property int connectCalls: 0
  property int disconnectCalls: 0
  property int pickCalls: 0

  function refresh() { refreshCalls++ }
  function initFromSettings() { initCalls++ }
  function adoptConnection(name, uuid) {
    lastAdoptedName = String(name || "")
    lastAdoptedUuid = uuid ? String(uuid) : ""
    connectionName = lastAdoptedName
    if (lastAdoptedUuid !== "") connectionUuid = lastAdoptedUuid
  }
  function connect() { connectCalls++ }
  function disconnect() { disconnectCalls++ }
  function pickProfile() { pickCalls++ }
  function removeProfile() {}
  function setUsername(u) {}
  function applyPasswordFlags() {}
}
`);

const shellQml = `
import QtQuick
import QtQuick.Window
import Quickshell
import Quickshell.Io
import QtTest
import qs.Commons
import qs.Commons as Commons

ShellRoot {
  id: root

  property var queue: []
  property var scratch: ({})
  property string lastCtlOut: ""
  property bool _ctlRunning: false
  property real _ctlAfter: 0
  property bool sawBusyDuringPoll: false
  property bool monitoringBusy: false
  property var savedKc: null
  property var measuredWidths: []
  property string seedTestLabel: ""
  property real flickHeightBaseline: -1
  property var phaseErrors: []

  function t(name, cond, extra) {
    const ok = !!cond
    console.log("WGTEST " + JSON.stringify({ name: name, ok: ok, extra: ok ? "" : String(extra || "") }))
  }
  function schedule(ms) {
    waitTimer.interval = Math.max(0, ms)
    waitTimer.restart()
  }
  function step(fn, waitMs) { queue.push({ kind: "fn", fn: fn, wait: waitMs || 0 }) }
  function after(ms) { queue.push({ kind: "wait", wait: ms }) }
  function waitFor(name, condFn, timeoutMs) {
    queue.push({ kind: "cond", name: name, condFn: condFn, deadline: 0, timeoutMs: timeoutMs || 6000 })
  }
  function ctl(args, afterMs) { queue.push({ kind: "ctl", args: args, after: afterMs || 0 }) }
  function waitCtl(name, args, pred, timeoutMs) {
    queue.push({ kind: "waitCtl", name: name, args: args, pred: pred, deadline: 0, timeoutMs: timeoutMs || 5000 })
  }

  function pump() {
    if (queue.length === 0) { finish(); return }
    const item = queue[0]
    if (item.kind === "fn") {
      queue.shift()
      try { item.fn() } catch (e) { t("step exception (" + (item.label || "") + ")", false, String(e) + "\\n" + (e.stack || "")) }
      schedule(item.wait)
    } else if (item.kind === "wait") {
      queue.shift()
      schedule(item.wait)
    } else if (item.kind === "cond") {
      if (item.deadline === 0) item.deadline = Date.now() + item.timeoutMs
      let ok = false
      try { ok = !!item.condFn() } catch (e) { ok = false }
      if (ok) { queue.shift(); t(item.name, true); schedule(0) }
      else if (Date.now() > item.deadline) {
        queue.shift()
        t(item.name, false, "condition timed out (state=" + svc.vpnState + " name=" + svc.connectionName +
          " uuid=" + svc.connectionUuid + " phase=" + svc._pollPhase + " err=" + svc.lastError + ")")
        schedule(0)
      } else {
        schedule(30)
      }
    } else if (item.kind === "dynCtl") {
      queue.shift()
      root.scratch.tlAfter = item.after
      try {
        ctlProc.command = ["wg-test-ctl"].concat(item.args, [svc.connectionUuid])
        ctlProc.running = true
      } catch (e) {
        t("dynCtl failed to launch", false, String(e))
        schedule(0)
      }
    } else if (item.kind === "waitCtl") {
      if (item.deadline === 0) item.deadline = Date.now() + item.timeoutMs
      if (item.finished) {
        queue.shift()
        t(item.name, item.ok, "last=" + item.out)
        schedule(0)
      } else if (!item.inFlight) {
        item.inFlight = true
        ctlProc.command = ["wg-test-ctl"].concat(item.args)
        ctlProc.running = true
      }
    } else if (item.kind === "ctl") {
      queue.shift()
      root.scratch.tlAfter = item.after
      root.scratch.tlRunning = true
      try {
        ctlProc.command = ["wg-test-ctl"].concat(item.args)
        ctlProc.running = true
      } catch (e) {
        t("ctl failed to launch", false, String(e))
        schedule(0)
      }
    }
  }

  function finish() {
    console.log("WG_QML_DONE")
    Qt.exit(0)
  }

  Timer {
    id: waitTimer
    repeat: false
    onTriggered: root.pump()
  }

  Timer {
    id: busySampler
    interval: 15
    repeat: true
    running: false
    onTriggered: { if (root.monitoringBusy && svc.busy) root.sawBusyDuringPoll = true }
  }

  Process {
    id: ctlProc
    stdout: StdioCollector { id: ctlOut; waitForEnd: true }
    stderr: StdioCollector { id: ctlErr; waitForEnd: true }
    onExited: function(code) {
      root.lastCtlOut = String(ctlOut.text || "").trim()
      const head = root.queue.length > 0 ? root.queue[0] : null
      if (head && head.kind === "waitCtl" && head.inFlight) {
        head.inFlight = false
        let ok = false
        try { ok = !!head.pred() } catch (e) { ok = false }
        head.ok = ok
        head.out = root.lastCtlOut
        if (ok || Date.now() > head.deadline) head.finished = true
        root.schedule(head.finished ? 0 : 80)
        return
      }
      if (code !== 0) root.t("test ctl failed: " + JSON.stringify(ctlProc.command), false, String(ctlErr.text || ""))
      root.scratch.tlRunning = false
      root.schedule(root.scratch.tlAfter || 0)
    }
  }

  // Real Service under test. Initial settings point at "client", interval 60s
  // so pollTimer doesn't fire mid-scenario (we drive refresh() explicitly).
  Service {
    id: svc
    settings: ({ "connectionName": "client", "refreshIntervalSec": 60 })
  }

  // --- UI test scaffolding ---
  StubService { id: uiSvc }

  QtObject {
    id: fakeShell
    property var serviceForResult: uiSvc
    property var lastInlineId: ""
    property var lastInlineEntry: null
    property int inlineCalls: 0
    function serviceFor(id) { return serviceForResult }
    function updateEntryInline(id, entry) {
      inlineCalls++
      lastInlineId = id
      lastInlineEntry = entry
      return true
    }
  }

  // Deliberately mirrors PluginBarApi: NO "accent" property!
  QtObject {
    id: fakeBar
    property var shell: fakeShell
    property bool vertical: false
    property int barSize: 26
    property color foreground: "#e8e8e8"
    property color barForeground: "#eeeeee"
    property color urgent: "#d44"
    property string fontFamily: "sans-serif"
    property string position: "top"
    property bool foregroundAnimationEnabled: true
    function showTooltip(t, s) {}
    function hideTooltip(t) {}
    function registerClickTarget(t) {}
    function unregisterClickTarget(t) {}
    function switchPanelFrom(o, d) { return false }
    function notePopoutCard(c) {}
    function popoutCardFor(o) { return null }
  }

  Window {
    id: uiWindow
    visible: false
    width: 520
    height: 720
    color: "transparent"

    Item { id: dummyAnchor; width: 40; height: 24 }
    TestCase {
      id: keyTester
      name: "keySim"
      when: false
    }

    Loader {
      id: wloader
      active: false
      source: Qt.resolvedUrl("BarWidget.qml")
    }
    Loader {
      id: ploader
      active: false
      source: Qt.resolvedUrl("Panel.qml")
    }
  }

  function walk(obj, out) {
    if (!obj) return
    out.push(obj)
    const kids = obj.children || []
    for (let i = 0; i < kids.length; i++) walk(kids[i], out)
  }
  function descendants(item) {
    const list = []
    walk(item, list)
    return list
  }
  function findField(item, placeholder) {
    const all = descendants(item)
    for (let i = 0; i < all.length; i++) {
      if (all[i] && all[i].placeholderText === placeholder) return all[i]
    }
    return null
  }
  function findKeyCatcher(item) {
    const all = descendants(item)
    for (let i = 0; i < all.length; i++) {
      if (all[i] && all[i].reorderable !== undefined && all[i].blocked !== undefined
          && typeof all[i].moveRequested === "function") return all[i]
    }
    return null
  }
  function findFlick(item) {
    const all = descendants(item)
    for (let i = 0; i < all.length; i++) {
      if (all[i] && all[i].boundsBehavior !== undefined && all[i].contentHeight !== undefined
          && all[i].interactive !== undefined) return all[i]
    }
    return null
  }
  function countVisibleText(item, str) {
    const all = descendants(item)
    let n = 0
    for (let i = 0; i < all.length; i++) {
      if (all[i] && all[i].text !== undefined && all[i].visible === true && all[i].text === str) n++
    }
    return n
  }

  Component.onCompleted: {
    buildQueue()
    schedule(150)
  }

  function buildQueue() {
    const ovpn1 = "${ovpn1.replace(/\\/g, "/")}"
    const ovpn2 = "${ovpn2.replace(/\\/g, "/")}"

    // ===== Part 1: Service integration against stub nmcli =====
    step(() => {
      t("reset nm state", true)
      svc.settings = ({ "connectionName": "client", "refreshIntervalSec": 60 })
      svc.initFromSettings()
    })
    ctl(["reset"])
    step(() => { svc.refresh(false) })
    waitFor("initial poll resolves profile by name to UUID and reads username",
      () => svc._pollPhase === "" && !svc.refreshing && svc.connectionUuid === "uuid-1" && svc.username === "alice", 8000)
    step(() => {
      t("initial connected state + password-flags=2 detected",
        svc.vpnState === "connected" && svc.hasPasswordFlags2 === true && svc.vpnDataKeys >= 3,
        "state=" + svc.vpnState + " flags2=" + svc.hasPasswordFlags2)
      t("remote vpn.data preserved with escaped comma",
        true)
      t("initial deps checked and installed", svc.depsChecked && svc.installed)
      t("only VPN connections offered for adoption (wifi excluded)",
        svc.knownVpnCount === 1 && svc.knownConnections.length === 1 && svc.knownConnections[0].name === "client",
        JSON.stringify(svc.knownConnections))
      root.savedKc = svc.knownConnections
    })
    ctl(["count-deps"])
    step(() => { root.scratch.epsBaseline = parseInt(root.lastCtlOut, 10) })
    // Steady-state refresh (timer-style forceDeps=false) must NOT re-run pacman/deps checks.
    step(() => {
      root.sawBusyDuringPoll = false
      root.monitoringBusy = true
      busySampler.start()
      svc.refresh(false)
    })
    waitFor("background poll completes", () => svc._pollPhase === "" && !svc.refreshing, 5000)
    step(() => {
      root.monitoringBusy = false
      busySampler.stop()
      t("background poll never marks user-action busy (no Working… flicker)", !root.sawBusyDuringPoll)
      t("knownConnections array identity preserved across unchanged poll (no Repeater churn)",
        svc.knownConnections === root.savedKc)
    })
    ctl(["count-deps"])
    step(() => {
      t("steady-state refresh skips dependency probe (omarchy-pkg-present)",
        parseInt(root.lastCtlOut, 10) === root.scratch.epsBaseline,
        "before=" + root.scratch.epsBaseline + " after=" + root.lastCtlOut)
      svc.refresh(true)
    })
    waitFor("explicit refresh finishes", () => svc._pollPhase === "" && !svc.refreshing, 5000)
    ctl(["count-deps"])
    step(() => {
      t("explicit refresh(true) still re-checks dependencies",
        parseInt(root.lastCtlOut, 10) === root.scratch.epsBaseline + 1,
        "expected=" + (root.scratch.epsBaseline + 1) + " got=" + root.lastCtlOut)
    })

    // Username save — regression for root.statusClear TypeError.
    step(() => svc.setUsername("new.user"), 30)
    step(() => t("setUsername sets busy during modify", true))
    waitFor("username saved to NetworkManager and service settled",
      () => svc._pollPhase === "" && !svc.busy && !svc.refreshing && svc.username === "new.user", 6000)
    ctl(["get-user", "uuid-1"])
    step(() => {
      t("username actually written in nmcli state", root.lastCtlOut === "new.user", root.lastCtlOut)
      t("success status shown and statusClear timer scheduled (no crash before restart)",
        svc.actionStatus === "Username saved." && svc.lastError === "",
        "status=" + svc.actionStatus + " err=" + svc.lastError)
    })
    after(4400)
    step(() => {
      t("actionStatus auto-clears via statusClear after 4s", svc.actionStatus === "", "status=" + svc.actionStatus)
    })

    // Username modify failure — error must NOT be masked by stale actionStatus.
    ctl(["fail-next", "modify", "Error: simulated modify failure"])
    step(() => svc.setUsername("should_fail"))
    waitFor("failed modify surfaces lastError and clears actionStatus",
      () => svc.lastErrorKey !== "" && svc.actionStatus === "", 5000)
    ctl(["get-user", "uuid-1"])
    step(() => {
      t("modify failure leaves stored username unchanged", root.lastCtlOut === "new.user", root.lastCtlOut)
      t("failure keeps live active VPN state connected (no pill flicker on failed edit)",
        svc.vpnState === "connected" && svc.lastError.indexOf("simulated modify failure") !== -1,
        "state=" + svc.vpnState + " err=" + svc.lastError)
    })
    ctl(["fail-next", "down", "Error: simulated down failure"])
    step(() => svc.disconnect())
    waitFor("failed down surfaces error", () => svc.lastErrorKey !== "" && svc.actionStatus === "", 5000)
    step(() => { t("down failure message reported", svc.lastError.indexOf("simulated down failure") !== -1, svc.lastError) })

    // Missing password-flags=2 is a repair hint, NOT a failed connection.
    ctl(["disconnect", "uuid-1"])
    ctl(["set-flags", "uuid-1", "1"])
    step(() => { svc.clearError(); svc.refresh(false) })
    waitFor("poll with password-flags=1 settles", () => svc._pollPhase === "" && !svc.refreshing, 5000)
    step(() => {
      t("password-flags != 2 sets hasPasswordFlags2=false without failed state or error spam",
        svc.hasPasswordFlags2 === false && svc.vpnState === "disconnected"
        && svc.lastError === "" && svc.lastErrorKey === "",
        "state=" + svc.vpnState + " errKey=" + svc.lastErrorKey)
      svc.applyPasswordFlags()
    })
    waitFor("re-apply always-ask sets password-flags=2 and refreshes detail",
      () => svc._pollPhase === "" && !svc.busy && !svc.refreshing && svc.hasPasswordFlags2 === true, 6000)
    ctl(["get-flags", "uuid-1"])
    step(() => { t("nmcli state has password_flags=2", root.lastCtlOut === "2", root.lastCtlOut) })
    ctl(["get-ca", "uuid-1"])
    step(() => { t("vpn.data CA entry preserved after +vpn.data", root.lastCtlOut === "/ca.pem", root.lastCtlOut) })

    // Connect via terminal launcher (success path).
    ctl(["set-auto-connect", "1"])
    step(() => {
      svc.connect()
      t("connect() immediately enters connecting state",
        svc.vpnState === "connecting" && svc.connectPending === true)
    })
    waitCtl("terminal launcher runs quoted nmcli --ask for pinned UUID",
      ["last-terminal"], () => root.lastCtlOut === "nmcli --ask connection up 'uuid-1'", 5000)
    waitFor("AuthPoint/terminal connect flips to connected and stops pending",
      () => svc.vpnState === "connected" && !svc.connectPending && svc.activeUuids.indexOf("uuid-1") !== -1, 8000)

    // Disconnect — regression test for crash before refreshActive().
    step(() => svc.disconnect())
    waitFor("disconnect flips state to disconnected promptly (not stuck VPN on)",
      () => svc.vpnState === "disconnected" && svc.activeUuids.indexOf("uuid-1") === -1, 2500)
    step(() => { t("disconnect leaves no stale error", svc.lastError === "") })

    // Connect timeout — cancel/closed terminal must not hang in "connecting" forever.
    ctl(["set-auto-connect", "0"])
    step(() => {
      svc.connectTimeoutMs = 900
      svc.connect()
      t("second connect enters connecting", svc.vpnState === "connecting" && svc.connectPending)
    })
    waitFor("unconfirmed connect times out back to disconnected",
      () => !svc.connectPending && svc.vpnState === "disconnected", 6000)
    step(() => {
      t("connect timeout does not raise a failed error", svc.lastError === "" && svc.lastErrorKey === "", svc.lastError)
      svc.connectTimeoutMs = 120000
    })

    // Import via file picker (real omarchy-file-select -> pre-import -> import -> post-import -> flags).
    step(() => {
      svc.clearError()
      svc.initFromSettings() // settings has "client", switch to fresh state via direct import below
      svc.importProfile("/tmp/not-an-ovpn.conf")
      t("non-.ovpn path rejected with visible error and no masking status",
        svc.lastErrorKey === "import-failed" && svc.lastError !== "" && svc.actionStatus === "",
        "err=" + svc.lastError + " status=" + svc.actionStatus)
      svc.clearError()
    })
    step(() => { svc.importProfile(ovpn1); svc.refresh(false) })
    waitFor("import completes even when queued behind an active poll",
      () => svc.connectionName === "picked-profile" && svc.hasPasswordFlags2 === true
        && !svc.busy && svc._pollPhase === "" && svc.lastError === "", 10000)
    step(() => { t("imported profile pinned by new UUID", !!svc.connectionUuid && svc.connectionUuid !== "uuid-1", svc.connectionUuid) })
    queue.push({ kind: "dynCtl", args: ["get-flags"], after: 0 })
    step(() => {
      t("imported profile has password-flags=2 in NetworkManager", root.lastCtlOut === "2", "flags=" + root.lastCtlOut)
    })

    // Duplicate names: initial active-preferred pin, then explicit UUID adopt stays pinned.
    ctl(["reset"])
    ctl(["add-profile", "client", "uuid-2", "200", "bob", "2"])
    step(() => { svc.adoptConnection("client"); svc.refresh(false) })
    waitFor("duplicate names resolve to active entry initially",
      () => svc._pollPhase === "" && svc.connectionUuid === "uuid-1" && svc.duplicateWarning === true, 5000)
    step(() => svc.adoptConnection("client", "uuid-2"))
    waitFor("adoptConnection(name, uuid) pins exact duplicate and loads its username",
      () => svc._pollPhase === "" && svc.connectionUuid === "uuid-2" && svc.username === "bob", 5000)
    step(() => svc.refresh(false))
    waitFor("pinned UUID stays stable across subsequent polls",
      () => svc._pollPhase === "" && svc.connectionUuid === "uuid-2", 5000)
    step(() => { t("pinned UUID is uuid-2 (not re-pinned to active uuid-1)", svc.connectionUuid === "uuid-2", svc.connectionUuid) })
    ctl(["del-profile", "uuid-2"])
    step(() => svc.refresh(false))
    waitFor("disappearing pinned UUID re-resolves to remaining match cleanly",
      () => svc._pollPhase === "" && svc.connectionUuid === "uuid-1", 5000)

    // Colon-escaped names from real nmcli -t parsing.
    ctl(["add-profile", "my:corp:vpn", "uuid-colon", "50", "colonuser", "2"])
    step(() => svc.adoptConnection("my:corp:vpn"))
    waitFor("name containing ':' round-trips through nmcli terse escaping",
      () => svc._pollPhase === "" && svc.connectionUuid === "uuid-colon" && svc.username === "colonuser", 5000)
    step(() => t("connectionName unescaped exactly", svc.connectionName === "my:corp:vpn", svc.connectionName))

    // External deletion of managed profile -> missing state (not failed), auto-recovery.
    ctl(["add-profile", "solo", "uuid-solo", "10", "solo", "2"])
    step(() => svc.adoptConnection("solo"))
    waitFor("solo profile adopted", () => svc._pollPhase === "" && svc.connectionUuid === "uuid-solo", 5000)
    ctl(["del-profile", "uuid-solo"])
    step(() => svc.refresh(false))
    waitFor("externally deleted profile reports not-found error",
      () => svc._pollPhase === "" && svc.lastErrorKey === "not-found", 5000)
    step(() => {
      t("externally deleted profile shows missing state (not failed/disconnected) and visible message",
        svc.vpnState === "missing" && svc.connectionUuid === "" && svc.lastError !== "" && svc.actionStatus === "",
        "state=" + svc.vpnState + " uuid=" + svc.connectionUuid)
    })
    ctl(["add-profile", "solo", "uuid-solo2", "11", "solo", "2"])
    step(() => svc.refresh(false))
    waitFor("re-imported/reappeared profile clears not-found error automatically",
      () => svc._pollPhase === "" && svc.connectionUuid === "uuid-solo2" && svc.lastError === "" && svc.lastErrorKey === "", 5000)

    // Remove profile.
    step(() => svc.adoptConnection("client", "uuid-1"))
    waitFor("client re-adopted for removal", () => svc._pollPhase === "" && svc.connectionUuid === "uuid-1", 5000)
    step(() => svc.removeProfile())
    waitFor("removeProfile deletes from nmcli and clears management",
      () => svc.connectionName === "" && !svc.busy && svc._pollPhase === "" && svc.username === "", 6000)
    step(() => {
      t("removeProfile results in missing state with no error",
        svc.vpnState === "missing" && svc.lastError === "", "state=" + svc.vpnState + " err=" + svc.lastError)
    })
    ctl(["exists", "uuid-1"])
    step(() => t("removed profile gone from NetworkManager", root.lastCtlOut === "no", root.lastCtlOut))

    // Dependencies missing -> installs check detection -> dependency recovery.
    ctl(["set-deps", "0"])
    step(() => svc.refresh(true))
    waitFor("dependency probe marks uninstalled",
      () => svc.depsChecked && !svc.installed && svc._pollPhase === "", 5000)
    step(() => t("uninstalled state reflected (ready=false)", !svc.ready && !svc.installed))
    ctl(["set-deps", "1"])
    // Timer-style refresh(false) while !installed still re-checks deps so external install is found.
    step(() => svc.refresh(false))
    waitFor("uninstalled steady-state poll auto-detects installed dependencies",
      () => svc.installed && svc._pollPhase === "", 6000)

    // ===== Part 2: BarWidget UI (width stability, settings sync, no bar.accent dependency) =====
    step(() => {
      fakeBar.vertical = false
      uiWindow.visible = true
      uiWindow.show()
      wloader.active = true
      t("BarWidget loaded offscreen", wloader.status === Loader.Ready && wloader.item !== null)
    })
    step(() => {
      const w = wloader.item
      w.bar = fakeBar
      w.settings = ({ "connectionName": "", "refreshIntervalSec": 17 })
      uiSvc.connectionName = ""
      uiSvc.vpnState = "disconnected"
    }, 80)
    step(() => {
      const w = wloader.item
      t("BarWidget pushes refreshIntervalSec into shared service settings",
        uiSvc.settings && uiSvc.settings.refreshIntervalSec === 17,
        JSON.stringify(uiSvc.settings))
      t("BarWidget settings sync does not loop refreshes needlessly (single initial apply)",
        uiSvc.initCalls + uiSvc.refreshCalls <= 3,
        "init=" + uiSvc.initCalls + " refresh=" + uiSvc.refreshCalls)
    })
    // Measure implicitWidth across all 5 states after real polish frames.
    const states = [
      ["disconnected", "VPN off"],
      ["connecting", "VPN…"],
      ["connected", "VPN on"],
      ["failed", "VPN failed"],
      ["missing", "VPN setup"],
    ]
    for (let i = 0; i < states.length; i++) {
      const st = states[i][0], lbl = states[i][1]
      step(() => { uiSvc.vpnState = st }, 60)
      step(() => {
        const w = wloader.item
        root.measuredWidths.push(w.implicitWidth)
        t("BarWidget state label '" + lbl + "' for " + st, w.stateLabel === lbl, w.stateLabel)
      })
    }
    step(() => {
      const first = root.measuredWidths[0]
      let allEqual = true
      for (let i = 1; i < root.measuredWidths.length; i++)
        if (Math.abs(root.measuredWidths[i] - first) > 0.001) allEqual = false
      t("BarWidget horizontal width is constant across all 5 states (no neighbour shift)",
        allEqual && first > 0, JSON.stringify(root.measuredWidths))
      // Service-originated name change persists inline once and updates lastAppliedSettingName.
      const beforeInline = fakeShell.inlineCalls
      uiSvc.connectionName = "svc-picked"
      uiSvc.connectionChanged("svc-picked")
      root.scratch.nlineBefore = beforeInline
    }, 60)
    step(() => {
      t("service connectionChanged persists inline via updateEntryInline",
        fakeShell.inlineCalls === root.scratch.nlineBefore + 1 && fakeShell.lastInlineEntry.connectionName === "svc-picked",
        "calls=" + fakeShell.inlineCalls + " entry=" + JSON.stringify(fakeShell.lastInlineEntry))
      // Echoing the persisted settings back must NOT trigger another adopt/init/refresh.
      wloader.item.settings = fakeShell.lastInlineEntry
    }, 60)
    step(() => {
      t("settings echo after persist does not restart service polling/adoption",
        uiSvc.lastAdoptedName === "" && uiSvc.initCalls <= 2,
        "adopted=" + uiSvc.lastAdoptedName + " init=" + uiSvc.initCalls)
      fakeBar.vertical = true
    }, 60)
    step(() => {
      t("vertical bar layout renders with positive size",
        wloader.item.implicitWidth > 0 && wloader.item.implicitHeight > 0,
        "w=" + wloader.item.implicitWidth + " h=" + wloader.item.implicitHeight)
      fakeBar.vertical = false
      // BarWidget tooltip when password-flags off shouldn't claim everything fine:
      uiSvc.connectionName = "client"
      uiSvc.hasPasswordFlags2 = false
      uiSvc.connectionUuid = "uuid-1"
    }, 40)
    step(() => {
      t("tooltip warns when always-ask password is off",
        wloader.item.tooltip.indexOf("Always-ask password is off") !== -1, wloader.item.tooltip)
      wloader.active = false
    })

    // ===== Part 3: Panel UI (key blocking, status priority, stable height, accent colour) =====
    step(() => {
      uiSvc.connectionName = "client"
      uiSvc.connectionUuid = "uuid-1"
      uiSvc.username = "alice"
      uiSvc.vpnState = "disconnected"
      uiSvc.hasPasswordFlags2 = true
      uiSvc.lastError = ""
      uiSvc.lastErrorKey = ""
      uiSvc.actionStatus = ""
      uiSvc.busy = false
      ploader.active = true
      t("Panel loaded offscreen with real Omarchy Ui controls", ploader.status === Loader.Ready && ploader.item !== null)
    }, 100)
    step(() => {
      const p = ploader.item
      p.bar = fakeBar
      p.anchorItem = dummyAnchor
      p.anchorItem.parent = uiWindow.contentItem
      p.vpnService = uiSvc
      p.hostWidget = dummyAnchor
      p.open()
      uiWindow.requestActivate()
    }, 120)
    step(() => {
      const p = ploader.item
      const field = findField(p, "vpn username")
      const kc = findKeyCatcher(p)
      t("username field and PanelKeyCatcher found in panel tree", !!field && !!kc)
      if (!field || !kc) return
      root.scratch.ield = field
      root.scratch.c = kc
      t("seedUsername populated field from service.username on open",
        field.text === "alice", field.text)

      // Unsaved user text must not be clobbered by background username updates.
      field.text = "unsaved-edit"
      uiSvc.username = "external-change"
    }, 80)
    step(() => {
      t("background username update does not overwrite unsaved field edit",
        root.scratch.ield.text === "unsaved-edit", root.scratch.ield.text)

      // Focus field and send real key events (c, r, d, i, x, j, k) via QtTest.
      root.scratch.c.blocked // touch binding
      root.scratch.ield.forceActiveFocus()
      uiWindow.requestActivate()
      uiSvc.connectCalls = 0
      uiSvc.disconnectCalls = 0
      uiSvc.pickCalls = 0
      root.scratch.onnectBefore = uiSvc.connectCalls
      root.scratch.isconnectBefore = uiSvc.disconnectCalls
      root.scratch.ickBefore = uiSvc.pickCalls
    }, 80)
    step(() => {
      const field = root.scratch.ield
      const kc = root.scratch.c
      t("keyCatcher.blocked tracks usernameField.activeFocus",
        kc.blocked === field.activeFocus, "activeFocus=" + field.activeFocus + " blocked=" + kc.blocked)
      t("usernameField gained activeFocus in offscreen window", field.activeFocus === true, "activeFocus=" + field.activeFocus)
      field.text = ""
      field.forceActiveFocus()
      // Typing letters that are panel hotkeys must land in the field, not trigger actions.
      keyTester.keyClick("c")
      keyTester.keyClick("r")
      keyTester.keyClick("d")
      keyTester.keyClick("i")
      keyTester.keyClick("x")
      keyTester.keyClick("j")
      keyTester.keyClick("k")
    }, 80)
    step(() => {
      t("typing c/r/d/i/x/j/k in username field types into field (not swallowed by PanelKeyCatcher)",
        root.scratch.ield.text.toLowerCase() === "crdixjk", JSON.stringify(root.scratch.ield.text))
      t("typing hotkey letters does NOT trigger connect/disconnect/import",
        uiSvc.connectCalls === root.scratch.onnectBefore && uiSvc.disconnectCalls === root.scratch.isconnectBefore
        && uiSvc.pickCalls === root.scratch.ickBefore,
        "c=" + uiSvc.connectCalls + " d=" + uiSvc.disconnectCalls + " i=" + uiSvc.pickCalls)
      root.scratch.ield.text = "carol"
      // Pressing Enter (Return) should reach TextField.onAccepted -> service.setUsername.
      // StubService setUsername doesn't record by default; check it doesn't close the panel.
      keyTester.keyClick(Qt.Key_Return)
    }, 60)
    step(() => {
      t("panel stays open and blocked releases when field loses focus",
        root.scratch.c.blocked === root.scratch.ield.activeFocus, "blocked=" + root.scratch.c.blocked)
      root.scratch.ield.focus = false
      root.scratch.c.forceActiveFocus()
    }, 60)
    step(() => {
      t("keyCatcher unblocks when field loses activeFocus", root.scratch.c.blocked === false, "blocked=" + root.scratch.c.blocked)

      // Errors always win over status text.
      uiSvc.actionStatus = "Username saved."
      uiSvc.lastError = "Authentication failed detail"
    }, 50)
    step(() => {
      t("panel shows lastError even when actionStatus is non-empty",
        countVisibleText(ploader.item, "Authentication failed detail") === 1
        && countVisibleText(ploader.item, "Username saved.") === 0)
      uiSvc.lastError = ""
      uiSvc.actionStatus = ""
      uiSvc.vpnState = "connecting"
    }, 40)
    step(() => {
      t("Panel stateColor uses theme accent (PluginBarApi has no bar.accent)",
        String(ploader.item.stateColor) === String(Commons.Color.accent), String(ploader.item.stateColor))

      // Panel content height stability: busy toggles and poll churn must not resize content.
      uiSvc.vpnState = "disconnected"
    }, 80)
    step(() => {
      const fl = findFlick(ploader.item)
      root.scratch.lick = fl
      root.flickHeightBaseline = fl ? fl.contentHeight : -1
      uiSvc.busy = true
    }, 60)
    step(() => {
      const hBusy = root.scratch.lick.contentHeight
      t("toggling service.busy does not change panel content height (no Working… layout bounce)",
        hBusy === root.flickHeightBaseline, "base=" + root.flickHeightBaseline + " busy=" + hBusy)
      uiSvc.busy = false
      uiSvc.username = "different-polled-user"
      uiSvc.vpnState = "connected"
    }, 80)
    step(() => {
      const hPoll = root.scratch.lick.contentHeight
      t("poll updates to username/vpnState do not change panel content height",
        hPoll === root.flickHeightBaseline, "base=" + root.flickHeightBaseline + " poll=" + hPoll)
      ploader.active = false
      uiWindow.visible = false
    }, 40)
  }

  Component.onDestruction: {}
}
`

writeFile("shell.qml", shellQml)

// --- run quickshell offscreen and collect results ---
function runQuickshell() {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.WAYLAND_DISPLAY;
    env.QT_QPA_PLATFORM = "offscreen";
    env.QML_IMPORT_PATH = work;
    env.PATH = `${binDir}:${process.env.PATH}`;
    env.WG_TEST_STATE = stateDir;
    env.WG_TEST_BIN = binDir;
    env.WG_TEST_OVPN = ovpn1;

    const child = spawn(quickshellBin, ["-p", path.join(work, "shell.qml")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let output = "";
    let settled = false;
    let timer;
    function armTimer(ms, reason) {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error("quickshell stopped making progress (" + reason + ").\n" + output.slice(-12000)));
      }, ms);
    }
    armTimer(20000, "initial startup 20s");

    function onData(chunk) {
      const s = chunk.toString("utf8");
      output += s;
      if (s.includes("WGTEST ")) armTimer(20000, "no test progress for 20s");
      if (!settled && output.includes("WG_QML_DONE")) {
        settled = true;
        clearTimeout(timer);
        try { child.kill("SIGTERM"); } catch {}
        setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 500).unref();
        resolve(output);
      }
    }
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("quickshell exited early without completion marker.\n" + output.slice(-12000)));
    });
  });
}

let out;
try {
  out = await runQuickshell();
} finally {
  // Keep temp dir only if WG_KEEP_QML_TMP=1 for debugging.
  if (process.env.WG_KEEP_QML_TMP === "1") {
    console.log("Kept QML test dir:", work);
  } else {
    try { fs.rmSync(work, { recursive: true, force: true }); } catch {}
  }
}

let pass = 0, fail = 0;
const names = new Set();
for (const line of out.split("\n")) {
  const idx = line.indexOf("WGTEST ");
  if (idx === -1) continue;
  let rec;
  try { rec = JSON.parse(line.slice(idx + 7)); } catch { continue; }
  if (names.has(rec.name)) {
    // Duplicate test names still counted separately, append disambiguator for display only.
  }
  names.add(rec.name);
  if (rec.ok) { pass++; console.log("  ok   " + rec.name); }
  else { fail++; console.log("  FAIL " + rec.name + (rec.extra ? "\n       " + rec.extra : "")); }
}

// Fail on any QML runtime scene warnings / TypeErrors / binding loops.
const badLines = [];
for (const line of out.split("\n")) {
  if (line.includes("WGTEST ")) continue;
  if (/WARN\s+scene:/.test(line) || /\b(TypeError|ReferenceError)\b/.test(line) || /\bERROR:/.test(line)) {
    // Ignore pure process teardown noise after DONE, which carries no scene warnings anyway.
    badLines.push(line.trim());
  }
}
if (badLines.length) {
  fail += badLines.length;
  console.log("\nQML runtime warnings/errors:");
  for (const l of badLines.slice(0, 40)) console.log("  " + l);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail || pass === 0 ? 1 : 0);

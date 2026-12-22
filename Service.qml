import QtQuick
import Quickshell
import Quickshell.Io
import "Vpn.js" as Vpn

// Headless NetworkManager OpenVPN backend for jaku8sko.watchguard-vpn.
//
// All nmcli invocations use discrete argv arrays built by Vpn.js — never
// shell string concatenation. The VPN password is never handled here at
// all: connect launches `nmcli --ask` in a floating terminal where the user
// types the password (and the AuthPoint "p" answer) directly. Auth-command
// output is therefore never captured, logged, or stored.
//
// Polling is single-flight: list + active run in parallel once per cycle,
// followed by one detail (show) query for the resolved UUID. Package
// presence (`omarchy-pkg-present` -> pacman) is only checked at startup,
// on explicit refresh, or while dependencies are missing — never on every
// timer tick. Refreshes requested mid-poll coalesce into one follow-up poll.
// Only user-initiated actions drive `busy`, so background polls never
// repaint or resize the panel.

Item {
  id: root

  property var settings: ({})

  // --- managed profile + live state ---
  property string connectionName: ""
  property string connectionUuid: ""
  property bool duplicateWarning: false
  property bool installed: false        // openvpn + networkmanager-openvpn present
  property bool depsChecked: false      // first dependency probe completed
  property bool listLoaded: false       // latest connection list succeeded
  property bool nmAvailable: true
  property string vpnState: "missing"   // missing | disconnected | connecting | connected | failed
  property bool connectPending: false   // terminal connect launched, waiting for activation
  property bool importing: false
  property string username: ""
  property bool hasPasswordFlags2: false
  property int vpnDataKeys: 0
  property string lastErrorKey: ""
  property string lastError: ""
  property string actionStatus: ""
  property bool refreshing: false

  // Test-tunable timeout for an unconfirmed interactive connect (2 min default
  // gives time to type password and approve the AuthPoint push).
  property int connectTimeoutMs: 120000

  readonly property int refreshIntervalSec: {
    const raw = settings && settings.refreshIntervalSec !== undefined ? settings.refreshIntervalSec : 5
    let v = parseInt(String(raw), 10)
    if (!isFinite(v)) v = 5
    return Math.max(2, Math.min(60, v))
  }

  // Only user-initiated work counts as busy. Background polling deliberately
  // stays out of `busy` so "Working…" doesn't blink on every poll interval.
  readonly property bool busy: importing || _queuedImportPath !== ""
    || modifyProc.running || flagsProc.running || downProc.running
    || deleteProc.running || pickProc.running
  readonly property bool ready: installed && nmAvailable
  readonly property bool pollInFlight: _pollPhase !== ""

  signal connectionChanged(string name)
  signal profileUpdated()

  // Poll pipeline internals: "" | "deps" | "lists" | "show".
  property string _pollPhase: ""
  property bool _listDone: false
  property bool _activeDone: false
  property bool _refreshQueued: false
  property bool _forceDepsQueued: false
  property string _queuedImportPath: ""
  property var _preImport: []
  property real _connectStartedAt: 0

  property var allConnections: []   // every NM connection (name/uuid/type/timestamp)
  property var activeUuids: []
  property var knownConnections: [] // [{name, uuid, type, timestamp}] vpn entries
  property int knownVpnCount: 0

  function initFromSettings() {
    const picked = Vpn.settingsPick(settings)
    _applyProfileIdentity(picked.connectionName, "")
    clearError()
    refresh(false)
  }

  function elide(text) {
    return Vpn.elideStatus(text)
  }

  function fail(key, detail) {
    lastErrorKey = key
    let msg = Vpn.errorMessage(key)
    if (msg === "") msg = Vpn.errorMessage("failed")
    lastError = detail ? msg + " (" + elide(detail) + ")" : msg
    // Never let a stale progress message hide the error in the panel.
    actionStatus = ""
    statusClear.stop()
    recomputeState()
  }

  function clearError() {
    lastErrorKey = ""
    lastError = ""
  }

  function setActionStatus(text) {
    actionStatus = text
    if (text !== "" && lastErrorKey === "" && !connectPending) statusClear.restart()
    else statusClear.stop()
  }

  function recomputeState() {
    const next = Vpn.stateForUuid(connectionUuid !== "", connectionUuid,
      activeUuids, lastErrorKey, connectPending)
    if (vpnState !== next) vpnState = next
  }

  function updateState() {
    recomputeState()
  }

  // --- profile identity & target resolution ---

  function _applyProfileIdentity(name, preferredUuid) {
    const changedUuid = connectionUuid !== preferredUuid
    connectionName = name
    connectionUuid = preferredUuid
    if (changedUuid) {
      username = ""
      hasPasswordFlags2 = false
      vpnDataKeys = 0
    }
    _syncDuplicateFlag()
  }

  function _syncDuplicateFlag() {
    if (!Vpn.isValidConnectionName(connectionName)) {
      if (duplicateWarning) duplicateWarning = false
      return
    }
    const dup = Vpn.findByName(allConnections, connectionName).length > 1
    if (duplicateWarning !== dup) duplicateWarning = dup
  }

  // Keep a pinned UUID while that exact profile still exists; only re-resolve
  // (active, else most recently used) on first resolve or when the pinned
  // profile disappears. Prevents hopping between duplicate names on polls.
  function resolveTarget() {
    if (!Vpn.isValidConnectionName(connectionName)) {
      if (connectionUuid !== "") connectionUuid = ""
      _syncDuplicateFlag()
      return
    }
    const matches = Vpn.findByName(allConnections, connectionName)
    _syncDuplicateFlag()
    if (connectionUuid !== "" && matches.length > 0) {
      for (let i = 0; i < matches.length; i++) {
        if (matches[i].uuid === connectionUuid) return
      }
    }
    const r = Vpn.resolveTarget(allConnections, activeUuids, connectionName)
    const nextUuid = r.entry ? r.entry.uuid : ""
    if (nextUuid !== connectionUuid) _applyProfileIdentity(connectionName, nextUuid)
  }

  // --- polling (single-flight pipeline) ---

  // forceDeps defaults to true for explicit refresh() calls; pollTimer passes
  // false so steady-state ticks reuse cached package state.
  function refresh(forceDeps) {
    const wantDeps = forceDeps !== false
    if (importing || importProc.running || _queuedImportPath !== "") {
      _refreshQueued = true
      _forceDepsQueued = _forceDepsQueued || wantDeps
      return
    }
    if (_pollPhase !== "") {
      _refreshQueued = true
      _forceDepsQueued = _forceDepsQueued || wantDeps
      return
    }
    const checkDeps = wantDeps || !depsChecked || !installed
    refreshing = true
    if (checkDeps) {
      _pollPhase = "deps"
      depsProc.command = Vpn.depsCheckArgv()
      depsProc.running = true
    } else {
      _beginListPhase()
    }
  }

  function _beginListPhase() {
    _pollPhase = "lists"
    _listDone = false
    _activeDone = false
    listProc.mode = "poll"
    listProc.command = Vpn.listArgv()
    listProc.running = true
    activeProc.command = Vpn.activeArgv()
    activeProc.running = true
  }

  function _checkListsDone() {
    if (_pollPhase !== "lists" || !_listDone || !_activeDone) return
    if (!listLoaded) {
      _endPoll()
      return
    }
    resolveTarget()
    if (connectionUuid === "") {
      _clearProfileDetail()
      if (Vpn.isValidConnectionName(connectionName)) {
        if (lastErrorKey !== "not-found") fail("not-found", "")
      } else if (lastErrorKey === "not-found") {
        clearError()
      }
      recomputeState()
      _endPoll()
      return
    }
    if (lastErrorKey === "not-found") clearError()
    if (connectPending && activeUuids.indexOf(connectionUuid) !== -1) _onConnectSucceeded()
    _pollPhase = "show"
    showProc.targetUuid = connectionUuid
    showProc.command = Vpn.showVpnArgv(connectionUuid)
    showProc.running = true
  }

  function _endPoll() {
    _pollPhase = ""
    refreshing = false
    recomputeState()
    _drainQueues()
  }

  function _drainQueues() {
    if (_pollPhase !== "" || importing || importProc.running) return
    if (_queuedImportPath !== "") {
      const path = _queuedImportPath
      _queuedImportPath = ""
      _startImport(path)
      return
    }
    if (_refreshQueued) {
      const forceDeps = _forceDepsQueued
      _refreshQueued = false
      _forceDepsQueued = false
      refresh(forceDeps)
    }
  }

  // Kept for callers that want to refresh inventory/active state explicitly;
  // both delegate to the single-flight pipeline (coalescing, never overlapping).
  function refreshLists() { refresh(false) }
  function refreshActive() { refresh(false) }

  function refreshVpnDetail() {
    if (_pollPhase === "") refresh(false)
  }

  function _clearProfileDetail() {
    username = ""
    hasPasswordFlags2 = false
    vpnDataKeys = 0
  }

  function ingestList(raw) {
    const all = Vpn.parseConnectionList(raw)
    allConnections = all
    const vpns = []
    for (let i = 0; i < all.length; i++) {
      if (all[i].type === "vpn") vpns.push(all[i])
    }
    // Only reassign when membership/order actually changes so the panel's
    // Repeater never tears down and recreates identical buttons on a poll.
    if (!Vpn.sameConnectionList(knownConnections, vpns)) knownConnections = vpns
    if (knownVpnCount !== vpns.length) knownVpnCount = vpns.length
  }

  // --- actions ---

  function installDeps() {
    clearError()
    setActionStatus("Installing OpenVPN packages…")
    // Terminal owns the sudo prompt; argv stays literal via pre-quoted command.
    Quickshell.execDetached(["omarchy-launch-floating-terminal-with-presentation",
      "omarchy-pkg-add " + Vpn.DEPS.join(" ")])
  }

  function pickProfile() {
    if (pickProc.running) return
    clearError()
    setActionStatus("Select an .ovpn profile…")
    pickProc.command = ["omarchy-file-select", "--title", "Select OpenVPN profile",
      "--extensions", "ovpn"]
    pickProc.running = true
  }

  function importProfile(ovpnPath) {
    const path = String(ovpnPath || "").trim()
    if (path === "") return
    if (!Vpn.isOvpnPath(path)) {
      fail("import-failed", "not an .ovpn file")
      return
    }
    if (importing || importProc.running || _queuedImportPath !== "") return
    clearError()
    if (_pollPhase !== "") {
      // Never drop an import just because a background poll is mid-flight.
      _queuedImportPath = path
      setActionStatus("Importing profile…")
      return
    }
    _startImport(path)
  }

  function _startImport(path) {
    clearError()
    importing = true
    setActionStatus("Importing profile…")
    listProc.mode = "pre-import"
    listProc.pendingPath = path
    listProc.command = Vpn.listArgv()
    listProc.running = true
  }

  function setUsername(name) {
    const user = String(name || "").trim()
    if (connectionUuid === "" || !Vpn.isValidUsername(user) || modifyProc.running) return
    clearError()
    setActionStatus("Saving username…")
    modifyProc.pendingUser = user
    modifyProc.command = Vpn.setUsernameArgv(connectionUuid, user)
    modifyProc.running = true
  }

  function applyPasswordFlags() {
    if (connectionUuid === "" || flagsProc.running) return
    clearError()
    setActionStatus("Enabling always-ask password…")
    flagsProc.command = Vpn.setPasswordFlagsArgv(connectionUuid)
    flagsProc.running = true
  }

  function connect() {
    if (connectionUuid === "") return
    clearError()
    connectPending = true
    _connectStartedAt = Date.now()
    vpnState = "connecting"
    setActionStatus("Opening terminal for password + AuthPoint MFA…")
    // Addressed by UUID so duplicate names cannot connect the wrong profile.
    Quickshell.execDetached(Vpn.connectTerminalArgv(connectionUuid))
    connectWatchdog.restart()
    // Re-poll shortly so activation is caught promptly.
    refresh(false)
  }

  function _onConnectSucceeded() {
    connectPending = false
    connectWatchdog.stop()
    clearError()
    setActionStatus("Connected.")
  }

  function disconnect() {
    if (connectionUuid === "" || downProc.running) return
    connectPending = false
    connectWatchdog.stop()
    clearError()
    setActionStatus("Disconnecting…")
    downProc.command = Vpn.downArgv(connectionUuid)
    downProc.running = true
  }

  function removeProfile() {
    if (connectionUuid === "" || deleteProc.running) return
    connectPending = false
    connectWatchdog.stop()
    clearError()
    setActionStatus("Removing VPN profile…")
    deleteProc.command = Vpn.deleteArgv(connectionUuid)
    deleteProc.running = true
  }

  // preferredUuid (optional) pins the exact profile clicked in the list even
  // when several share a name. name-only callers behave as before.
  function adoptConnection(name, preferredUuid) {
    let clean = String(name || "").trim()
    const uuid = preferredUuid ? String(preferredUuid) : ""
    let pinnedUuid = ""
    if (uuid !== "") {
      for (let i = 0; i < allConnections.length; i++) {
        const entry = allConnections[i]
        if (entry.uuid === uuid && entry.type === "vpn") {
          clean = entry.name
          pinnedUuid = entry.uuid
          break
        }
      }
    }
    if (!Vpn.isValidConnectionName(clean)) return
    clearError()
    _applyProfileIdentity(clean, pinnedUuid)
    connectionChanged(clean)
    refresh(false)
  }

  // --- timers ---

  Timer {
    id: pollTimer
    interval: root.refreshIntervalSec * 1000
    repeat: true
    running: true
    triggeredOnStart: true
    onTriggered: root.refresh(false)
  }

  Timer {
    // Watches shared VPN state after launching the interactive terminal.
    // Never touches secrets and always terminates (on connect or timeout).
    id: connectWatchdog
    interval: 2000
    repeat: true
    onTriggered: {
      if (!root.connectPending) {
        stop()
        return
      }
      if (root.connectionUuid !== "" && root.activeUuids.indexOf(root.connectionUuid) !== -1) {
        root._onConnectSucceeded()
        root.recomputeState()
        root.refresh(false)
        return
      }
      if (Date.now() - root._connectStartedAt >= root.connectTimeoutMs) {
        root.connectPending = false
        stop()
        // User closed/cancelled the terminal: return to disconnected without
        // poisoning the error state, and leave a plain status note.
        root.setActionStatus("Not connected — if the terminal was closed, press Connect to try again.")
        root.recomputeState()
        return
      }
      root.refresh(false)
    }
  }

  Timer {
    id: statusClear
    interval: 4000
    repeat: false
    onTriggered: if (root.lastErrorKey === "" && !root.connectPending) root.actionStatus = ""
  }

  // --- processes ---

  Process {
    id: depsProc
    command: []
    stderr: StdioCollector { id: depsErr; waitForEnd: true }
    onExited: function(code) {
      const wasInstalled = root.installed
      root.depsChecked = true
      root.installed = code === 0
      if (!root.installed) {
        root.nmAvailable = true
        root._endPoll()
        return
      }
      if (!wasInstalled && root.actionStatus.indexOf("Installing") === 0) {
        root.setActionStatus("OpenVPN support installed.")
      }
      if (root._pollPhase === "deps") root._beginListPhase()
    }
  }

  Process {
    id: listProc
    property string mode: "poll"      // poll | pre-import | post-import
    property string pendingPath: ""
    command: []
    stdout: StdioCollector { id: listOut; waitForEnd: true }
    stderr: StdioCollector { id: listErr; waitForEnd: true }
    onExited: function(code) {
      const out = String(listOut.text || "")
      const errText = String(listErr.text || "")

      if (listProc.mode === "poll") {
        if (code !== 0) {
          root.nmAvailable = false
          root.listLoaded = false
          root.fail("nm-unavailable", errText)
          root._listDone = true
          root._checkListsDone()
          return
        }
        root.nmAvailable = true
        root.listLoaded = true
        root.ingestList(out)
        // Do NOT resolveTarget() here: activeProc runs in parallel and may not
        // have updated activeUuids yet. _checkListsDone() resolves once both finish.
        if (root.lastErrorKey === "nm-unavailable" && root.connectionUuid !== "") {
          root.clearError()
          root.recomputeState()
        }
        root._listDone = true
        root._checkListsDone()
        return
      }

      if (listProc.mode === "pre-import") {
        if (code !== 0) {
          listProc.mode = "poll"
          root.importing = false
          root.fail("nm-unavailable", errText)
          root._drainQueues()
          return
        }
        root._preImport = Vpn.parseConnectionList(out)
        listProc.mode = "do-import"
        importProc.pendingPath = listProc.pendingPath
        importProc.command = Vpn.importArgv(listProc.pendingPath)
        importProc.running = true
        return
      }

      if (listProc.mode === "post-import") {
        listProc.mode = "poll"
        root.importing = false
        if (code !== 0) {
          root.fail("nm-unavailable", errText)
          root._drainQueues()
          return
        }
        root.ingestList(out)
        const after = root.allConnections
        const viaStdout = Vpn.parseImportStdout(importProc.captured)
        let foundByUuid = null
        if (viaStdout) {
          for (let i = 0; i < after.length; i++) {
            if (after[i].uuid === viaStdout.uuid) { foundByUuid = after[i]; break }
          }
        }
        const vpnOnly = []
        for (let j = 0; j < after.length; j++) {
          if (after[j].type === "vpn") vpnOnly.push(after[j])
        }
        const foundDiff = Vpn.detectImported(root._preImport, vpnOnly)
        const pick = foundByUuid || foundDiff || viaStdout
        if (pick && pick.name !== "") {
          let pinnedUuid = foundByUuid || foundDiff ? pick.uuid : ""
          root.clearError()
          root._applyProfileIdentity(pick.name, pinnedUuid)
          root.connectionChanged(pick.name)
          // flagsProc re-runs a full refresh on completion (success or error),
          // which brings hasPasswordFlags2 and state up to date in one pass.
          root.applyPasswordFlags()
          if (!flagsProc.running) root.refresh(false)
        } else {
          root.fail("import-failed", "imported connection not found")
          root._drainQueues()
        }
      }
    }
  }

  Process {
    id: importProc
    property string pendingPath: ""
    property string captured: ""
    command: []
    stdout: StdioCollector { id: importOut; waitForEnd: true }
    stderr: StdioCollector { id: importErr; waitForEnd: true }
    onExited: function(code) {
      importProc.captured = String(importOut.text || "")
      if (code !== 0) {
        listProc.mode = "poll"
        root.importing = false
        const errText = String(importErr.text || importProc.captured || "")
        root.fail(Vpn.classifyError(errText, code) || "import-failed", errText)
        root.refresh(false)
        root._drainQueues()
        return
      }
      listProc.mode = "post-import"
      listProc.command = Vpn.listArgv()
      listProc.running = true
    }
  }

  Process {
    id: activeProc
    command: []
    stdout: StdioCollector { id: activeOut; waitForEnd: true }
    stderr: StdioCollector { id: activeErr; waitForEnd: true }
    onExited: function(code) {
      if (code === 0) {
        const all = Vpn.parseConnectionList(String(activeOut.text || ""))
        const uuids = []
        for (let i = 0; i < all.length; i++) uuids.push(all[i].uuid)
        if (!Vpn.sameStringSet(uuids, root.activeUuids)) {
          root.activeUuids = uuids
          if (root.connectionUuid !== "" && uuids.indexOf(root.connectionUuid) !== -1
              && root.connectPending) {
            root._onConnectSucceeded()
          }
          root.recomputeState()
        }
      }
      root._activeDone = true
      root._checkListsDone()
    }
  }

  Process {
    id: showProc
    property string targetUuid: ""
    command: []
    stdout: StdioCollector { id: showOut; waitForEnd: true }
    stderr: StdioCollector { id: showErr; waitForEnd: true }
    onExited: function(code) {
      // Never attribute a detail result to a different pinned UUID.
      const belongs = showProc.targetUuid === root.connectionUuid
      if (code !== 0) {
        const errText = String(showErr.text || "")
        const key = Vpn.classifyError(errText, code)
        if (key === "not-found") {
          root.fail("not-found", "")
        } else if (key === "nm-unavailable") {
          root.nmAvailable = false
          root.fail(key, errText)
        }
      } else if (belongs) {
        const parsed = Vpn.parseVpnShow(String(showOut.text || ""))
        root.username = parsed.username
        root.hasPasswordFlags2 = Vpn.hasPasswordFlags2(parsed.data)
        root.vpnDataKeys = Object.keys(parsed.data).length
        // Missing password-flags=2 is a repairable config hint shown in the
        // panel, not a connection failure — do not set lastError here.
      }
      root.recomputeState()
      if (root._pollPhase === "show") root._endPoll()
    }
  }

  Process {
    id: modifyProc
    property string pendingUser: ""
    command: []
    stdout: StdioCollector { id: modifyOut; waitForEnd: true }
    stderr: StdioCollector { id: modifyErr; waitForEnd: true }
    onExited: function(code) {
      if (code !== 0) {
        root.fail(Vpn.classifyError(String(modifyErr.text || ""), code), String(modifyErr.text || ""))
        return
      }
      root.username = modifyProc.pendingUser
      root.clearError()
      root.setActionStatus("Username saved.")
      root.profileUpdated()
      root.refresh(false)
    }
  }

  Process {
    id: flagsProc
    command: []
    stdout: StdioCollector { id: flagsOut; waitForEnd: true }
    stderr: StdioCollector { id: flagsErr; waitForEnd: true }
    onExited: function(code) {
      if (code !== 0) {
        root.fail(Vpn.classifyError(String(flagsErr.text || ""), code), String(flagsErr.text || ""))
        root.refresh(false)
        return
      }
      root.clearError()
      root.setActionStatus("Always-ask password enabled.")
      root.profileUpdated()
      root.refresh(false)
    }
  }

  Process {
    id: downProc
    command: []
    stdout: StdioCollector { id: downOut; waitForEnd: true }
    stderr: StdioCollector { id: downErr; waitForEnd: true }
    onExited: function(code) {
      if (code !== 0) {
        root.fail(Vpn.classifyError(String(downErr.text || ""), code), String(downErr.text || ""))
        return
      }
      root.clearError()
      root.setActionStatus("Disconnected.")
      root.refresh(false)
    }
  }

  Process {
    id: deleteProc
    command: []
    stdout: StdioCollector { id: deleteOut; waitForEnd: true }
    stderr: StdioCollector { id: deleteErr; waitForEnd: true }
    onExited: function(code) {
      if (code !== 0) {
        root.fail(Vpn.classifyError(String(deleteErr.text || ""), code), String(deleteErr.text || ""))
        return
      }
      root._applyProfileIdentity("", "")
      root._clearProfileDetail()
      root.duplicateWarning = false
      root.clearError()
      root.setActionStatus("VPN profile removed.")
      root.connectionChanged("")
      root.refresh(false)
    }
  }

  Process {
    id: pickProc
    command: []
    stdout: StdioCollector { id: pickOut; waitForEnd: true }
    stderr: StdioCollector { id: pickErr; waitForEnd: true }
    onExited: function(code) {
      const picked = String(pickOut.text || "").trim()
      if (code !== 0 || picked === "") {
        const pickErrText = String(pickErr.text || "")
        if (code === 127 || /No such file|not found/i.test(pickErrText))
          root.fail("import-failed", pickErrText || "file picker unavailable")
        else
          root.actionStatus = ""
        return
      }
      root.importProfile(picked.split("\n")[0])
    }
  }
}

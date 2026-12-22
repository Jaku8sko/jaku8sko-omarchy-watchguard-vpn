import QtQuick
import qs.Ui
import qs.Commons
import qs.Commons as Commons

// Bar widget for jaku8sko.watchguard-vpn: compact VPN state pill.
// Click toggles the management panel; middle/right click refreshes state.
// The Service.qml singleton (same plugin, kind "service") owns all nmcli
// traffic; this widget only reads its properties.
BarWidget {
  id: root
  moduleName: "jaku8sko.watchguard-vpn"

  readonly property var service: bar && bar.shell ? bar.shell.serviceFor("jaku8sko.watchguard-vpn") : null

  readonly property string vpnState: service ? service.vpnState : "missing"
  readonly property string connName: service ? service.connectionName : setting("connectionName", "")
  readonly property string stateLabel: {
    if (!service) return "VPN…"
    if (service.depsChecked && !service.installed) return "VPN setup"
    switch (root.vpnState) {
    case "connected": return "VPN on"
    case "connecting": return "VPN…"
    case "failed": return "VPN failed"
    case "missing": return "VPN setup"
    default: return "VPN off"
    }
  }
  readonly property string glyph: "󰖂"
  readonly property color glyphColor: {
    if (!service || !bar) return Commons.Color.foreground
    if (root.vpnState === "connected") return bar.foreground
    if (root.vpnState === "failed") return bar.urgent
    return Qt.darker(bar.foreground, 1.55)
  }
  readonly property string tooltip: {
    if (!service) return "WatchGuard VPN is loading"
    if (service.depsChecked && !service.installed) return "OpenVPN support is not installed — open to install"
    if (root.connName === "") return "No VPN profile — open to import an .ovpn file"
    let tip = root.connName + ": " + root.vpnState
    if (service.lastError !== "") tip += "\n" + service.lastError
    else if (service.hasPasswordFlags2) tip += "\nPassword is requested every connect (never stored)"
    else if (service.connectionUuid !== "") tip += "\nAlways-ask password is off — open panel to repair"
    return tip
  }

  // Constant horizontal footprint: measured once against every possible
  // state label so state changes never resize the widget, push neighbours
  // around, or shift an open panel's anchor.
  readonly property real glyphSlotWidth: Math.ceil(glyphMetrics.width)
  readonly property real labelSlotWidth: Math.ceil(Math.max(
    labelMetricsOff.width,
    labelMetricsOn.width,
    labelMetricsConnecting.width,
    labelMetricsFailed.width,
    labelMetricsSetup.width
  ))
  readonly property real pillFixedWidth: glyphSlotWidth + Style.space(6)
    + labelSlotWidth + button.scaledHorizontalMargin * 2

  TextMetrics {
    id: glyphMetrics
    text: root.glyph
    font.family: button.fontFamily
    font.pixelSize: button.fontSize
  }
  TextMetrics {
    id: labelMetricsOff
    text: "VPN off"
    font.family: button.fontFamily
    font.pixelSize: button.fontSize
  }
  TextMetrics {
    id: labelMetricsOn
    text: "VPN on"
    font.family: button.fontFamily
    font.pixelSize: button.fontSize
  }
  TextMetrics {
    id: labelMetricsConnecting
    text: "VPN…"
    font.family: button.fontFamily
    font.pixelSize: button.fontSize
  }
  TextMetrics {
    id: labelMetricsFailed
    text: "VPN failed"
    font.family: button.fontFamily
    font.pixelSize: button.fontSize
  }
  TextMetrics {
    id: labelMetricsSetup
    text: "VPN setup"
    font.family: button.fontFamily
    font.pixelSize: button.fontSize
  }

  function open() { if (panelLoader.item) panelLoader.item.open() }
  function close() { if (panelLoader.item) panelLoader.item.close() }
  function closeForPopoutSwitch() { if (panelLoader.item) panelLoader.item.closeForPopoutSwitch() }
  function togglePanel() { if (panelLoader.item) panelLoader.item.toggle() }
  readonly property bool popoutSwitchClosing: panelLoader.item ? panelLoader.item.popoutSwitchClosing === true : false

  function doRefreshLocal() { if (root.service) root.service.refresh(true) }

  // Persist the managed connection name inline on this widget's shell.json
  // entry (the sanctioned settings store). Only the name — never secrets.
  property string lastAppliedSettingName: ""
  property bool settingsSynced: false

  function persistConnectionName(name) {
    if (!root.bar || !root.bar.shell || typeof root.bar.shell.updateEntryInline !== "function") return
    const entry = { id: root.moduleName }
    for (let key in settings) if (key !== "id") entry[key] = settings[key]
    entry.connectionName = String(name || "")
    root.bar.shell.updateEntryInline(root.moduleName, entry)
  }

  function persistFromService(name) {
    let clean = String(name || "")
    root.lastAppliedSettingName = clean
    root.persistConnectionName(clean)
  }

  function injectPanel() {
    const target = panelLoader.item
    if (!target) return
    if ("bar" in target) target.bar = root.bar
    if ("settings" in target) target.settings = root.settings
    if ("anchorItem" in target) target.anchorItem = button
    if ("hostWidget" in target) target.hostWidget = root
    if ("vpnService" in target) target.vpnService = root.service
  }

  // Widget settings (shell.json bar entry) are the authority on load and when
  // the user edits them; service-side changes (Import, IPC adopt) flow back
  // through connectionChanged -> updateEntryInline and update
  // lastAppliedSettingName first, so echoes never restart or reset the service.
  function syncService() {
    if (!root.service) return
    const want = String(root.setting("connectionName", "") || "")
    root.service.settings = ({
      "connectionName": want,
      "refreshIntervalSec": root.setting("refreshIntervalSec", 5)
    })
    if (!root.settingsSynced || want !== root.lastAppliedSettingName) {
      root.settingsSynced = true
      root.lastAppliedSettingName = want
      if (want !== root.service.connectionName) {
        if (want !== "") root.service.adoptConnection(want)
        else root.service.initFromSettings()
      } else {
        root.service.refresh(false)
      }
    }
  }

  onServiceChanged: {
    root.syncService()
    root.injectPanel()
  }
  onBarChanged: {
    root.syncService()
    root.injectPanel()
  }
  onSettingsChanged: {
    root.syncService()
    root.injectPanel()
  }

  // Declarative Connections tears down automatically if service changes,
  // avoiding stacked manual signal handlers.
  Connections {
    target: root.service
    function onConnectionChanged(name) { root.persistFromService(name) }
  }

  implicitWidth: button.implicitWidth
  implicitHeight: button.implicitHeight

  Loader {
    id: panelLoader
    active: true
    source: Qt.resolvedUrl("Panel.qml")
    visible: false
    onLoaded: {
      root.injectPanel()
      Qt.callLater(root.injectPanel)
    }
  }

  Commons.ShellIpc {
    target: "jaku8sko.watchguard-vpn"

    function status(): string {
      if (!root.service) return "WatchGuard VPN service is not running"
      const lines = ["connection: " + (root.connName || "(none)"),
        "state: " + root.vpnState,
        "username: " + (root.service.username || "(unset)"),
        "always-ask password: " + (root.service.hasPasswordFlags2 ? "yes" : "no")]
      if (root.service.duplicateWarning) lines.push("note: duplicate profile names — managing by ID")
      if (root.service.lastError !== "") lines.push("error: " + root.service.lastError)
      return lines.join("\n")
    }
    function open(): void { root.open() }
    function close(): void { root.close() }
    function show(): void { root.open() }
    function hide(): void { root.close() }
    function toggle(): void { root.togglePanel() }
    function refresh(): string {
      if (!root.service) return "service_unavailable"
      root.service.refresh(true)
      return "ok"
    }
    function connect(): string {
      if (!root.service) return "service_unavailable"
      root.service.connect()
      return "ok"
    }
    function disconnect(): string {
      if (!root.service) return "service_unavailable"
      root.service.disconnect()
      return "ok"
    }
    function adopt(name: string): string {
      if (!root.service) return "service_unavailable"
      root.service.adoptConnection(name)
      return "ok"
    }
  }

  WidgetButton {
    id: button
    anchors.fill: parent
    bar: root.bar
    labelVisible: false
    hasVisualContent: true
    fixedWidth: root.vertical ? -1 : root.pillFixedWidth
    fixedHeight: root.vertical ? Style.bar.iconSlot * 2 : -1
    horizontalMargin: 8.5
    tooltipText: root.tooltip
    active: root.vpnState === "connected"
    onPressed: function(b) {
      if (b === Qt.MiddleButton || b === Qt.RightButton) {
        root.doRefreshLocal()
        return
      }
      root.togglePanel()
    }

    // Anchored directly (no Row positioner): glyph position and label slot
    // never lag a frame behind text changes or drift when labels resize.
    Text {
      id: glyphText
      visible: !root.vertical
      x: button.scaledHorizontalMargin
      anchors.verticalCenter: parent.verticalCenter
      width: root.glyphSlotWidth
      height: root.glyphSlotWidth
      text: root.glyph
      textFormat: Text.PlainText
      color: root.glyphColor
      font.family: button.fontFamily
      font.pixelSize: button.fontSize
      horizontalAlignment: Text.AlignHCenter
      verticalAlignment: Text.AlignVCenter
    }
    Text {
      id: stateLabelText
      visible: !root.vertical
      anchors.left: glyphText.right
      anchors.leftMargin: Style.space(6)
      width: root.labelSlotWidth
      anchors.verticalCenter: parent.verticalCenter
      text: root.stateLabel
      textFormat: Text.PlainText
      color: button.foreground
      font.family: button.fontFamily
      font.pixelSize: button.fontSize
      horizontalAlignment: Text.AlignLeft
      verticalAlignment: Text.AlignVCenter
      renderType: Text.NativeRendering
    }

    Text {
      id: glyphTextVertical
      visible: root.vertical
      anchors.top: parent.top
      anchors.left: parent.left
      anchors.right: parent.right
      height: Style.bar.iconSlot
      text: root.glyph
      textFormat: Text.PlainText
      color: root.glyphColor
      font.family: button.fontFamily
      font.pixelSize: button.fontSize
      horizontalAlignment: Text.AlignHCenter
      verticalAlignment: Text.AlignVCenter
    }
    Text {
      id: stateTextVertical
      visible: root.vertical
      anchors.top: glyphTextVertical.bottom
      anchors.left: parent.left
      anchors.right: parent.right
      height: Style.bar.iconSlot
      text: root.vpnState === "connected" ? "on" : "off"
      textFormat: Text.PlainText
      color: button.foreground
      font.family: button.fontFamily
      font.pixelSize: Style.font.caption
      horizontalAlignment: Text.AlignHCenter
      verticalAlignment: Text.AlignVCenter
    }
  }
}

import { createTopologyCanvas } from "./canvas.js";
import {
  arrange,
  bubbleText,
  canLink,
  cardForNode,
  escapeHtml,
  findTopologyEdge,
  findTopologyNode,
  linkCondition,
  nodeCondition,
  placeNodes,
  topologyState
} from "./model.js";
import { panelHtml } from "./panel.js";

const START_PATIENCE_MS = 5 * 60 * 1000;

const PAGE = `
<section class="section sv-card topology">
  <div class="sv-card-head">
    <div>
      <h2 class="section-title sv-section-heading">Topology</h2>
      <div id="topologyStatus" class="topology-status"></div>
    </div>
    <div class="topology-actions">
      <button id="topologyAdd" class="button" type="button">
        <span class="material-symbols-outlined" aria-hidden="true">add</span>
        <span>Add Instance</span>
      </button>
      <button id="topologyTidy" class="button dm-icon-button" type="button" title="Tidy up" aria-label="Tidy up">
        <span class="material-symbols-outlined" aria-hidden="true">account_tree</span>
      </button>
      <button id="topologyFit" class="button dm-icon-button" type="button" title="Show everything" aria-label="Show everything">
        <span class="material-symbols-outlined" aria-hidden="true">fit_screen</span>
      </button>
    </div>
  </div>
  <div class="topology-body">
    <div class="topology-graph-shell">
      <div id="topologyGraph" class="topology-graph" aria-hidden="true"></div>
      <div id="topologyCards" class="topology-cards" role="group" aria-label="Instances"></div>
      <div id="topologyBubbles" class="topology-bubbles" aria-hidden="true"></div>
      <div id="topologyEmpty" class="topology-empty hidden">
        <strong>No Instances yet</strong>
        <span>Add two, then draw an arrow between them.</span>
      </div>
    </div>
    <aside id="topologyInspector" class="topology-inspector" aria-label="Details"></aside>
  </div>
</section>`;

function loadStyles(root) {
  return new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = new URL("./topology.css", import.meta.url).href;
    link.onload = resolve;
    link.onerror = () => reject(new Error("Its styles did not load."));
    root.append(link);
  });
}

export default async function mount(root, launcher) {
  // Cytoscape leaves itself on `window`.
  await Promise.all([loadStyles(root), window.cytoscape || import("./vendor/cytoscape.min.js")]);
  root.insertAdjacentHTML("beforeend", PAGE);

  const part = (id) => root.querySelector(`#${id}`);
  const panel = part("topologyInspector");
  const empty = part("topologyEmpty");
  const status = part("topologyStatus");

  let canvas = null;
  let fitted = "";
  let saveTimer = 0;
  let panelMarkup = "";
  const moved = new Map();
  const view = {
    state: { topology: launcher.data, instances: launcher.instances() },
    nodeId: "",
    edgeId: "",
    drafts: new Map(),
    purposeDrafts: new Map(),
    replies: new Map(),
    chats: new Map(),
    sending: new Set(),
    checks: new Map(),
    checking: new Set(),
    connecting: new Set(),
    connectWhenReady: new Map(),
    linkErrors: new Map()
  };

  const node = (id) => findTopologyNode(view.state, id);
  const edge = (id) => findTopologyEdge(view.state, id);

  // Changes the map through the shell half, which answers with the map as it is then.
  async function change(action, payload) {
    view.state = { ...view.state, topology: await launcher.call(action, payload) };
    render();
  }

  function report(error) {
    launcher.notify(error.message, "error");
  }

  function select({ nodeId = "", edgeId = "" } = {}) {
    view.nodeId = nodeId;
    view.edgeId = edgeId;
    render();
  }

  function sendingEdges() {
    return new Set([...view.sending].filter((key) => key.startsWith("edge:")).map((key) => key.slice(5)));
  }

  function renderMap() {
    if (!root.offsetParent) return;
    canvas ||= createTopologyCanvas({
      cytoscape: window.cytoscape,
      instanceIcon: launcher.instanceIcon,
      graphEl: part("topologyGraph"),
      cardsEl: part("topologyCards"),
      bubblesEl: part("topologyBubbles"),
      onSelect: select,
      onLink: link,
      onMove: saveLayout,
      mayLink: (source, target) => canLink(view.state, source, target)
    });
    const { nodes, edges } = topologyState(view.state);
    const busy = sendingEdges();
    canvas.render({
      nodes: nodes.map((item) => cardForNode(item, view.state)),
      edges: edges.map((item) => {
        const { tone, text } = linkCondition(item, view.state);
        const working = view.connecting.has(item.id) || view.connectWhenReady.has(item.id) || busy.has(item.id);
        return { id: item.id, source: item.source, target: item.target, tone, working, label: !working && (tone === "problem" || tone === "note") ? text : "" };
      }),
      positions: placeNodes(nodes, edges, moved),
      selected: view.edgeId || view.nodeId
    });
    const key = nodes.map((item) => item.id).sort().join();
    if (key !== fitted) canvas.fit();
    fitted = key;
  }

  // State updates arrive all the time. The panel changes only when its content does, and
  // then whoever is typing keeps the field, the caret and an unsent draft.
  function renderPanel() {
    const html = panelHtml(view);
    if (html === panelMarkup) return;
    panelMarkup = html;
    const focused = panel.contains(document.activeElement) ? document.activeElement : null;
    const keep = focused?.dataset.keep;
    const caret = keep ? [focused.selectionStart, focused.selectionEnd] : null;
    const scroll = panel.scrollTop;
    panel.innerHTML = html;
    panel.scrollTop = scroll;
    const next = keep ? panel.querySelector(`[data-keep="${CSS.escape(keep)}"]`) : null;
    if (!next) return;
    next.focus({ preventScroll: true });
    next.setSelectionRange(...caret);
  }

  function render() {
    if (view.edgeId && !edge(view.edgeId)) view.edgeId = "";
    if (view.nodeId && !node(view.nodeId)) view.nodeId = "";
    const { nodes, edges } = topologyState(view.state);
    const connected = edges.filter((item) => item.status === "connected").length;
    status.textContent = !nodes.length ? ""
      : connected ? `${nodes.length} Instances, ${connected} ${connected === 1 ? "connection" : "connections"}`
        : "Drag from one Instance to another to let it delegate work";
    empty.classList.toggle("hidden", nodes.length > 0);
    renderMap();
    renderPanel();
  }

  function saveLayout() {
    const nodes = canvas.positions();
    for (const { id, position } of nodes) moved.set(id, position);
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => change("layout", { nodes }).catch(report), 450);
  }

  function tidy() {
    const { nodes, edges } = topologyState(view.state);
    if (!canvas || !nodes.length) return;
    canvas.move(arrange(nodes, edges), () => {
      canvas.fit();
      saveLayout();
    });
  }

  async function link(source, target) {
    try {
      await change("link", { source, target });
    } catch (error) {
      report(error);
      return;
    }
    const created = topologyState(view.state).edges.find((item) => item.source === source && item.target === target);
    if (!created) return;
    select({ edgeId: created.id });
    const asleep = [source, target].some((id) => node(id)?.kind === "local" && !nodeCondition(node(id), view.state).awake);
    if (created.canConnect && !asleep) await connect(created.id);
  }

  async function connect(id) {
    if (!edge(id) || view.connecting.has(id)) return;
    view.connecting.add(id);
    view.connectWhenReady.delete(id);
    view.linkErrors.delete(id);
    view.checks.delete(id);
    render();
    try {
      // A connection that lost its network has to be let go before it can be made again.
      if (edge(id).canDisconnect) await change("disconnect", id);
      await change("connect", id);
    } catch (error) {
      view.linkErrors.set(id, error);
    }
    view.connecting.delete(id);
    render();
  }

  function startAndConnect(id) {
    const { source, target } = edge(id);
    view.linkErrors.delete(id);
    view.connectWhenReady.set(id, Date.now());
    for (const end of [source, target].map(node)) {
      const { awake, pending } = nodeCondition(end, view.state);
      if (end.kind === "local" && !awake && !pending) launcher.startInstance(end.id);
    }
    render();
  }

  function connectReadyLinks() {
    for (const [id, since] of view.connectWhenReady) {
      const waiting = edge(id);
      const ends = waiting ? [waiting.source, waiting.target].map(node) : [];
      if (waiting && Date.now() - since < START_PATIENCE_MS) {
        if (ends.every((end) => end && nodeCondition(end, view.state).awake)) connect(id);
        continue;
      }
      view.connectWhenReady.delete(id);
      if (waiting) view.linkErrors.set(id, { message: "An Instance took too long to start." });
    }
  }

  async function check(id) {
    if (view.checking.has(id)) return;
    view.checking.add(id);
    render();
    const result = await launcher.call("check", id).catch((error) => ({ ok: false, error: error.message }));
    view.checking.delete(id);
    view.checks.set(id, result);
    render();
  }

  async function send(key) {
    const message = String(view.drafts.get(key) || "").trim();
    if (!message || view.sending.has(key)) return;
    const via = key.startsWith("edge:") ? edge(key.slice(5)) : null;
    const targetId = via ? via.target : key.slice(5);
    view.sending.add(key);
    view.replies.delete(key);
    if (via) canvas?.say(via.source, message, "sent");
    render();
    const result = await launcher.call("send", {
      edgeId: via?.id,
      targetNodeId: targetId,
      contextId: view.chats.get(key),
      message
    }).catch((error) => ({ ok: false, error: error.message }));
    view.sending.delete(key);
    // Follow-up questions stay in the chat the first one opened.
    if (!via && result.contextId) view.chats.set(key, result.contextId);
    view.replies.set(key, { ...result, from: node(targetId)?.label || "Instance" });
    if (result.ok && view.drafts.get(key)?.trim() === message) view.drafts.delete(key);
    if (result.ok && !result.pending) canvas?.say(targetId, bubbleText(result.response), "reply");
    render();
    panel.querySelector(".topology-reply")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  async function saveProfile(id, patch) {
    const current = node(id);
    if (!current) return;
    try {
      await change("profile", { id, role: current.role || "peer", purpose: current.purpose || "", ...patch });
      view.purposeDrafts.delete(id);
      render();
    } catch (error) {
      report(error);
    }
  }

  function openAddDialog() {
    const selected = node(view.nodeId);
    const local = selected?.kind === "local" && !selected.missing ? selected : null;
    const choices = {
      new: { symbol: "add_box", title: "New Instance", text: "Run another Agent Zero on this computer.", run: launcher.createInstance },
      ...(local ? { clone: { symbol: "content_copy", title: `Clone ${local.label}`, text: "Start from a copy of the selected Instance.", run: () => clone(local.id) } } : {}),
      remote: { symbol: "public", title: "Remote Instance", text: "Add one that runs on a server, by its web address.", run: launcher.addRemoteInstance }
    };
    const { element, close } = launcher.openDialog({
      title: "Add Instance",
      html: `<div class="topology-choices">${Object.entries(choices).map(([id, { symbol, title, text }]) => `
        <button class="topology-choice" type="button" data-choice="${id}">
          <span class="material-symbols-outlined" aria-hidden="true">${symbol}</span>
          <span><strong>${escapeHtml(title)}</strong><span>${text}</span></span>
        </button>`).join("")}</div>`
    });
    element.addEventListener("click", (event) => {
      const choice = choices[event.target.closest("[data-choice]")?.dataset.choice];
      if (!choice) return;
      close();
      choice.run();
    });
    element.querySelector("[data-choice]").focus();
  }

  function clone(id) {
    launcher.cloneInstance({ id, name: node(id)?.label });
  }

  const panelActions = {
    "show-edge": (id) => select({ edgeId: id }),
    "start-connect": startAndConnect,
    start: launcher.startInstance,
    clone,
    open: launcher.openInstance,
    remove: (id) => change("unlink", id).catch(report),
    connect,
    check,
    "new-chat": (key) => {
      view.chats.delete(key);
      view.replies.delete(key);
      render();
      panel.querySelector(`[data-draft="${CSS.escape(key)}"]`)?.focus();
    }
  };

  part("topologyAdd").addEventListener("click", openAddDialog);
  part("topologyTidy").addEventListener("click", tidy);
  part("topologyFit").addEventListener("click", () => canvas?.fit());
  panel.addEventListener("click", (event) => {
    const target = event.target.closest("[data-action]");
    if (target) panelActions[target.dataset.action]?.(target.dataset.id);
  });
  panel.addEventListener("input", ({ target }) => {
    if (target.dataset.draft) view.drafts.set(target.dataset.draft, target.value);
    if (target.dataset.purpose) view.purposeDrafts.set(target.dataset.purpose, target.value);
  });
  panel.addEventListener("change", ({ target }) => {
    if (target.dataset.role) saveProfile(target.dataset.role, { role: target.value });
    if (target.dataset.purpose) saveProfile(target.dataset.purpose, { purpose: target.value });
    if (target.matches("[data-add-target]") && target.value) link(view.nodeId, target.value);
  });
  panel.addEventListener("submit", (event) => {
    event.preventDefault();
    send(event.target.dataset.send);
  });
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || !event.target.dataset.draft) return;
    event.preventDefault();
    send(event.target.dataset.draft);
  });
  launcher.onChange(() => {
    view.state = { topology: launcher.data, instances: launcher.instances() };
    connectReadyLinks();
    render();
  });
  launcher.onShow(() => {
    render();
    canvas?.fit();
  });
  render();

  return () => {
    window.clearTimeout(saveTimer);
    canvas?.destroy();
  };
}

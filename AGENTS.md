# Topology

## Purpose

A plugin of the Agent Zero Launcher: a map of Instances whose arrows let one Agent Zero delegate work to another over A2A. The plugin contract is `docs/plugins.md` in `agent0ai/a0-launcher`.

## Ownership

- `plugin.json`: what the Launcher and the plugin index show.
- `thumbnail.png` (256 x 256, at most 20 KB) and `screenshots/` (1280 x 720): shown before the plugin is added and in the index. Take screenshots with throwaway Instances; they must not show private names.
- `app/`: the page. `index.js` mounts it and holds its state; `canvas.js` draws cards and arrows; `panel.js` writes the details panel as HTML; `model.js` holds the rules without a DOM; `topology.css` styles it.
- `app/vendor/`: Cytoscape.js, unchanged, with its license.
- `shell/index.js`: the actions the page can call and the Launcher events it follows.
- `shell/graph.js`: the saved map, and the map as shown.
- `shell/access.js`: what a connection changes inside two Instances, and how that is taken back.
- `shell/docker.js` and `shell/container_scripts.js`: the topology network, and requests made from inside an Instance.
- `shell/messages.js`: asking an Agent Zero and reading its answer.
- `shell/team.js`: the wording of the team skill, and the team part of an Instance's secrets.

## Contracts

- An arrow is directed: its source may delegate to its target. A remote source never reaches a local target.
- A connection that cannot be tested is rolled back completely. Disconnecting, deleting an Instance, and removing the plugin undo everything the connection did, and nothing the user did. Removal fails, and names them, while Instances it has to change do not answer.
- Access tokens live only in the source Instance's secrets. They never reach the page, the saved map, a log or an error message, and never leave this computer over plain `http` or go to a loopback target. On the private network, local Instances use `http`.
- The topology network must not become an Instance's gateway (`GwPriority: -1`), or Docker reassigns its host ports. A network of that name without the plugin's labels is never touched. Docker lists only running containers on a network, so every container, stopped ones too, must leave it before it is deleted: otherwise it cannot start again.
- Changes to the map run one after another. Sending a message does not wait in that queue.
- Text from Instances is escaped in `panel.js` and `model.js` before it becomes HTML.
- No dependencies and no build step: the repository is what the Launcher installs.

## Verification

```bash
npm test
```

For visible changes, link the folder into the Launcher as the README says, and connect two throwaway Instances.

# Topology

[![A0 Launcher Plugin](https://api.agent-zero.ai/launcher/plugins/badge.svg?repo=agent0ai/a0-launcher-topology)](https://www.agent-zero.ai/p/launcher/plugins/?repo=agent0ai/a0-launcher-topology)

A plugin for the [Agent Zero Launcher](https://github.com/agent0ai/a0-launcher). Draw an arrow from one Instance to another, and the first can hand work to the second.

![Planner delegates to Coder and Researcher on the Topology page](screenshots/1-team.png)

## Install

In the Launcher, open **Plugins**, enter `agent0ai/a0-launcher-topology` and choose **Add**. Topology then has its own page in the side panel.

Checking a plugin's code before you add or update it is your responsibility. Agent Zero does not review or scan plugins.

## Use

1. **Draw an arrow.** Point at an Instance and drag its dot to another one. The arrow turns green when the connection has been tested.
2. **Say what each is good at.** Select an Instance and describe it in a few words. Its teammates read this when they decide whom to ask.
3. **Ask the first one.** It brings in its teammates when they fit the work. You can ask from the map or in the Instance itself.

Arrows work between Instances on this computer, from this computer to a remote Instance, and between remote Instances. A remote Instance cannot reach one on this computer. Remote Instances need an `https` address and a login saved in the Launcher.

## What a connection changes

- Local Instances join a private Docker network, `a0-launcher-topology`. With Docker 28 or later, their ports stay as they are.
- The Instance that receives work gets its A2A server turned on.
- The Instance that sends work gets an access token among its secrets.
- Both get a short team skill that says who their teammates are. The one that sends work also gets `launcher-team.promptinclude.md`, so it knows them in every chat.

Disconnecting takes all of this back. An A2A server that was already on stays on. The Launcher saves no tokens. An Instance that is stopped or offline at that moment keeps its A2A server on, and a remote one its token, until you can reach it again.

**Removing** the plugin disconnects everything first. If an Instance does not answer, the plugin stays and names it, so you can start it and try again. **Turning it off** leaves connections working, but nobody looks after them. Turn it on again before you remove it, or they stay.

## Develop

Link your clone into the Launcher's plugins folder. On Linux:

```bash
mkdir -p ~/.config/a0-launcher/plugins/agent0ai
ln -s "$PWD" ~/.config/a0-launcher/plugins/agent0ai/a0-launcher-topology
```

Restart the Launcher once. After a change, turn the plugin off and on.

```bash
npm test
```

The tests need Node.js 22 or later and no packages.

## Credits

Topology began as [a contribution by Chadwick (@TerminallyLazy)](https://github.com/agent0ai/a0-launcher/pull/9) to the Launcher. The map is drawn with [Cytoscape.js](https://js.cytoscape.org/), under the MIT license in [`app/vendor/cytoscape.LICENSE`](app/vendor/cytoscape.LICENSE).

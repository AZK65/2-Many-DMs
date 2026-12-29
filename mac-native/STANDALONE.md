# Standalone Mac build

Use a clean checkout of the desired revision on macOS 14 or newer. Install the Swift command line tools, a self-contained Node 24 distribution with npm, and Go compatible with sync/mautrix/go.mod. Run the following from the repository root.

```sh
bash mac-native/standalone.sh
open ".local/standalone/2ManyDMs.app"
```

The build packages the committed web client, worker, Node, connector dependencies, X bridge and a new empty database. Build separately for each Mac architecture. This is a development build with a local signature. Distribution requires a separate signing, notarization and dependency licensing review.

Inbox, Board, Tasks, Network, Outreach and Automations use SwiftUI. Command-F returns to inbox search. Shift-Command-O opens the corresponding page in the default browser. Use the browser for advanced actions such as editing campaign sequences, editing automation rules and managing connections. Optional integrations still need their provider credentials and any external tools they use.

On first launch the app reuses an existing local inbox on port 3000 if present. It remembers that choice and waits for that service on later launches. This preserves accounts, sessions and history without migrating or duplicating them. The lightweight build from build.sh always uses an external service.

On a fresh Mac with ports 3000 and 4001 free, the standalone app installs its private runtime in ~/Library/Application Support/2ManyDMs/Service and starts both services on loopback. Close the window to leave the app running. Quit to end the built-in services. A worker crash triggers a restart. The web server and sync worker share a persistent database and per-install encryption key. Protect this entire directory and back it up as a unit while the app is stopped.

This first version leaves an installed runtime untouched on upgrade. Replacing the app alone updates the Swift shell only. Do not delete the Service directory to upgrade. An automatic migration of existing runtimes is not included.

# Game install (not committed)

Put a local Turmoil install here:

```text
game/Turmoil/
  Turmoil.exe
  Turmoil_Data/
  BepInEx/                 # BepInEx 5.4.x
  BepInEx/plugins/         # deploy VibeGamer.Turmoil.Observer.dll here
```

## How to set up

1. Copy or symlink your Turmoil game folder to `game/Turmoil/`.
2. Install **BepInEx 5.4.23.5** (or compatible 5.4.x) into that folder.
3. Build the Observer plugin and copy the DLL into `game/Turmoil/BepInEx/plugins/`:

```powershell
dotnet build plugins/TurmoilObserver/TurmoilObserver.csproj -c Release
# or: plugins/TurmoilObserver/deploy.ps1  (game must be closed)
```

4. Launch the game; Observer listens on `http://127.0.0.1:17890` (`GET /health`).

The plugin project resolves assemblies from `game/Turmoil/Turmoil_Data/Managed` and `game/Turmoil/BepInEx/core` (see `plugins/TurmoilObserver/Directory.Build.props`).

Do **not** commit the game binaries — they are gitignored.

# Turmoil type map (2026-07-14)

Reversing via `ilspycmd` 8.2 against `Assembly-CSharp.dll` and `Turmoil.dll`.

## Screen / flow

| Source | How |
| --- | --- |
| `UnityEngine.SceneManagement.SceneManager.GetActiveScene().name` | Primary screen id |
| Scene names | `MainMenuScene`, `TownScene`, `LevelScene`, `LevelExcerpt` |
| `SceneSwitcher` (static) | `IsCampaign`, `IsChallenge`, `IsMultiplayer`, `DeepMode`, `PreviousScene`, `SceneToLoad` |
| `MainMenu` | Present on main menu scene |
| `MainMenu.singleGameMenu` (`SingleGameMenuConfig`) | Single-player overlay (same scene); check `activeInHierarchy` |
| `LandPanel` / `AreaDefinition` | Area tiles: `IsAvailable`, `provinceName`, `seedIndex`, `landPanelCheck` = selected |
| `MainStreet` | Town hub |
| `LevelScript` + `level` (`Turmoil.Level`) | In-field simulation |
| `MenuListener` | `AnyMenuOpen`, `registeredMenus` active transforms → open overlay menus |

## Money / values

| Field | Path |
| --- | --- |
| Campaign money | `CampaignManager.CampaignData.ActivePlayer.Money` (`TenantData.Money` : `int`) |
| Campaign occasion (season/turn) | `CampaignManager.CampaignData.Occasion` |
| Campaign stocks | `CampaignManager.CampaignData.ActivePlayer.Stocks` |
| In-level money | `LevelScript.level.Data.Money` (`Fix64`, cast via `(float)` / `(int)`) |
| In-level day | `LevelScript.level.CurrentDay`, `CurrentDate` |
| Debt / interest | `level.Data.Debt`, `level.Data.Interest` |
| Oil in silos | sum `level.Data.Silos[*].Supply.Oil` |
| Company oil price | `level.Data.Companies[*].OilPrice` |
| Dynamite left | `level.Data.RemainingDynamite` |

Null-safe: `CampaignManager.CampaignSave` / `CampaignData` may be null on main menu → set `raw.error = "no_run_session"`.

## Actions (candidates only)

From `Turmoil.Level` affordance flags while in `LevelScene`:

- `CanAffordWagon`, `CanAffordWagonUpgrade`, `CanAffordSilo`, `CanAffordRefinery`
- `CanAffordRigDrillUpgrade`, `CanAffordDynamite`, `CanAffordDowser`, `CanAffordMole`
- `CanAffordElbowToggle`

Also list active `MenuListener.registeredMenus` names when open.

On `TownScene`, expose high-level hub actions from known building types when `MainStreet` exists (bank/finance style labels in `raw` / actions with enabled=true as navigation candidates).

## Key assemblies

- `Assembly-CSharp.dll`: UI MonoBehaviours (`LevelScript`, `MainMenu`, `MainStreet`, `MenuListener`, `CampaignManager`)
- `Turmoil.dll`: simulation (`Level`, `LevelData`, `TenantData`, `CampaignData`, `Fix64`)

## Tooling

```text
dotnet tool install -g ilspycmd --version 8.2.0.7535
ilspycmd <dll> -t TypeName
```

## Level excerpt (settlement)

| Source | Fields |
| --- | --- |
| `LevelExcerpt.instance` | private `earnings`, `spendings`, `profit`; tabs via `summaryPanelText` etc.; `CloseExcerpt()` |
| `SceneSwitcher.LevelStats` | `TotalSpendings`, `EarlyWithdrawalBonus`, `CalcMoneyEarned()`, ... |
| `SceneSwitcher.LevelGenInput.Seed` | seed shown on excerpt UI |

## OilField perception (player-known only)

| Field | Path / rule |
| --- | --- |
| `field.wellsKnown` | hit elbows ∪ `!FogAt(center\|corners)` ∪ dowser `TargetWellIndex`; supply only if hit/fogClear |
| `field.moleIntel` | `LevelData` internal `GasWellsFound`, `WaterWellsFound`, `LavaWellsFound`, `HardRockWellsFound` |
| `field.obstacles` | Rock/lava triangles with fogClear \| moleFound \| destroyed — never full map |
| `field.fogCleared` | `Ground` cell centers where `FogAt` is false; stride 1–2 |
| `field.pipeEstimates` | `Level.EstimatePipeBuildPrice(elbow, target, out rock, out water, out hardProgress)` |
| `ownedRigs` | `LevelData.OwnedRigs` inventory; distinct from `field.rigs` |
| Rig spill | `Rig.OverflowTimer`, `OilFillFactor`, `Config.RigOilCapacity` |

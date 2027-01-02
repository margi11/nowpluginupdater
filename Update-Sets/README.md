# Now Plugin Updater 2.0.0 — update set import

Release files are in the repository root:

| File | Content |
|---|---|
| `NowPluginUpdater200.xml` | The application, 275 objects. New install or upgrade from 1.7.2 |
| `NowPluginUpdater200_ATF.xml` | Optional ATF suite *NPU 2.0 smoke* (6 tests), not part of the application |

## Import

1. **All → System Update Sets → Retrieved Update Sets → Import Update Set from XML**, upload the file.
2. Open the record, **Preview Update Set**, resolve any problem.
3. **Commit Update Set**.

The update set ships no system property: see the main `README.md` for the optional ones. Remote instances, aliases and credentials are environment data and are not part of the release.

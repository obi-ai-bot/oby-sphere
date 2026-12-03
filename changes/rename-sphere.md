### Upgrading

- **`SPHERE_NAME` names a Sphere, then renames it only when you change it.** Admins can now rename a Sphere, and a restart, a cold start or another instance keeps their name. A new value of `SPHERE_NAME` (or `--name`) still renames the Sphere at the next start, and the audit log says so. A relay of 0.6.1 or before, started on the same Redis store, writes its own `SPHERE_NAME` back at every start: once this version has started there, a name the environment already gave is refused. Update every deployment that shares the store.

### Added

- **Admins rename the Sphere.** Policy has a **Name** row first, and `obysphere admin rename "<new name>"` does the same from a terminal.
  - Everyone sees the new name at once: on the front door, with invites, in every console's tab, side panel and title bar, and in each member's profile, which the menu bar and the CLI read.
  - A name is one line of words, at most 80 characters. The relay cleans it as it cleans a member's name: control and invisible characters out, spaces folded.
  - Only admins rename a Sphere. It changes nothing about who reads what: the join key already read the name, for the front door.
- **`obysphere admin release <handle>`** gives a removed member's handle out again, as the console's **Release handle** does, so a new member may join with it. Until now only a browser could, though the CLI's own words told members to ask an admin for it.
- **On the relay:** `POST /api/admin/name {name}` answers `{sphere: {name}}`. It's audited as `rename`, with the old and new names and who did it, and every stream hears a `sphere` event (`{name}`). See [API.md](API.md).

---

kanban-plugin: basic

---

## Backlog

- [ ] Design **API contract** with [[Architecture/Specs|Specs]] #backend [due:: 2026-12-05] [priority:: high] ^card-spec
    Capture edge cases for offline sync.
    Verify `baseVersion` conflict flow.
- [ ] Overdue audit due:: 2026-11-01 priority:: medium #ops


## In Progress (3)

- [ ] Implement Kanban board parser @{2026-12-10} #frontend
	Supports tab-indented continuation lines too.


## Done

**Complete**
- [x] Ship PA-203 foundation [completion:: 2026-12-03]


***

## Archive

- [x] Old sprint task #archived

%% kanban:settings
```
{"kanban-plugin":"basic","lane-width":280,"list-collapse":[false,false,false],"tag-colors":[{"tagKey":"#backend","color":"rgba(10, 102, 255, 1)"}],"custom-unknown-key":{"nested":true,"keep":"verbatim"}}
```
%%

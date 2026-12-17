# Fence aware

Date: 2026-12-17

## Context

### All repos
Shared rules.

### nest
Nest facts.

## Preflight

**nest**
```bash
echo preflight
```

## Steps

### 1a — Fenced

```yaml
repo: nest
branch: feat/x
mode: auto
depends: []
```

**Goal:** G.

**Prompt**
Write a markdown file with this content:

```markdown
# Not a title
## Steps
### 9z — not a step
**Gate**
```

Then stop.

**Done when**
- D.

**Verify**
```bash
# a comment line is not a command
echo one

echo two
```


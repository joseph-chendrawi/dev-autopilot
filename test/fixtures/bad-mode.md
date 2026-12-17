# Bad mode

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

### 1a — Bad mode

```yaml
repo: nest
branch: feat/x
mode: manual
depends: []
```

**Goal:** G.

**Prompt**
P.

**Verify**
```bash
true
```


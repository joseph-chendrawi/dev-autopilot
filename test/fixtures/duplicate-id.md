# Duplicate id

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

### 1a — First

```yaml
repo: nest
branch: feat/1a
mode: auto
depends: []
```

**Goal:** Goal of 1a.

**Prompt**
Do the thing for 1a.

**Done when**
- It is done.

**Verify**
```bash
echo verify 1a
```

### 1a — Again

```yaml
repo: nest
branch: feat/1a
mode: auto
depends: []
```

**Goal:** Goal of 1a.

**Prompt**
Do the thing for 1a.

**Done when**
- It is done.

**Verify**
```bash
echo verify 1a
```


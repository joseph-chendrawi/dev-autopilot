# Good roadmap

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

### 1b — Second

```yaml
repo: flutter
branch: feat/1b
mode: auto
depends: [1a]
```

**Goal:** Goal of 1b.

**Prompt**
Do the thing for 1b.

**Done when**
- It is done.

**Verify**
```bash
echo verify 1b
```

### 1c — Deploy

```yaml
repo: nest
branch: none
mode: gated
depends: [1a, 1b]
```

**Goal:** Live afterwards.

**Gate**
- [ ] Deploy from tag `auto/x/1c`.

Evidence:
- It shows.


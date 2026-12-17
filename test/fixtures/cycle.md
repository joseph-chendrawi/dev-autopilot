# Cycle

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
depends: [1c]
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
repo: nest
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

### 1c — Third

```yaml
repo: nest
branch: feat/1c
mode: auto
depends: [1b]
```

**Goal:** Goal of 1c.

**Prompt**
Do the thing for 1c.

**Done when**
- It is done.

**Verify**
```bash
echo verify 1c
```

### 2a — Self

```yaml
repo: nest
branch: feat/2a
mode: auto
depends: [2a]
```

**Goal:** Goal of 2a.

**Prompt**
Do the thing for 2a.

**Done when**
- It is done.

**Verify**
```bash
echo verify 2a
```


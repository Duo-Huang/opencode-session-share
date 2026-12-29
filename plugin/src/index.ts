import { Plugin } from "@opencode/plugin"
import { compactForUpload } from "./compact"
import { SessionShareRpc } from "./rpc"
import {
  createShare,
  endpoint,
  generateShareKeyPair,
  prepareShare,
  revokeBySession,
  syncShare,
  type PluginOptions,
  type ShareMeta,
} from "./client"
import { normalizeSession } from "./normalize"
import {
  needsCatchUp,
  persistedRunning,
  sessionMarker,
  sessionTime,
} from "./session-state"
import {
  endpointFromShareUrl,
  normalizeEndpoint,
  parseShareKey,
  shareKey,
  SHARE_PREFIX,
} from "./storage"
import type { ShareKind } from "./types"

type StoredShare = ShareMeta & {
  privateKey: string
  directory: string
  /** Missing on legacy local records created before Markdown shares. */
  kind?: ShareKind
  /** Base URL of the service that owns this share. */
  endpoint?: string
}

type ShareState = StoredShare & {
  sessionID: string
  kind: ShareKind
  storageKey: string
  timer?: ReturnType<typeof setTimeout>
  dirty: boolean
  syncing: boolean
  lastEventAt?: number
  lastSyncedMarker?: number
}

type StoredShareItem = {
  key: string
  sessionID: string
  directory: string
  kind: ShareKind
  stored: StoredShare
}

const SHARE_CONSENT_KEY = "share_consent_v2"

const EXECUTION_EVENTS = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const

const TERMINAL_EXECUTION_EVENTS = new Set<string>([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

// Mirror the TUI's busy state: started → running, any terminal event → idle.
const executionRunning = (type: string): boolean | undefined => {
  if (type === "session.execution.started") return true
  if (TERMINAL_EXECUTION_EVENTS.has(type)) return false
  return undefined
}

// Content is uploaded at part boundaries, not for every delta. Execution
// lifecycle events drive the live "running" state.
const RELEVANT_EVENTS = new Set<string>([
  "session.idle",
  ...EXECUTION_EVENTS,
  "session.deleted",
  "session.renamed",
  "session.metadata.updated",
  "session.model.selected",
  "session.agent.selected",
  "session.inbox.delivered",
  "session.synthetic",
  "session.text.ended",
  "session.reasoning.ended",
  "session.tool.success",
  "session.tool.failed",
  "session.shell.ended",
  "session.step.ended",
  "session.step.failed",
  "session.compaction.ended",
  "session.revert.staged",
  "session.revert.cleared",
  "session.revert.committed",
])

export default Plugin.define({
  id: "opencode-session-share",
  async setup(ctx) {
    const pluginOptions = ctx.options as PluginOptions
    const shares = new Map<string, ShareState>()
    const busySessions = new Map<string, boolean>()
    const controller = new AbortController()
    let stopped = false
    let catchUpRunning = false

    const stateKey = (sessionID: string, kind: ShareKind) => `${sessionID}:${kind}`
    const statesForSession = (sessionID: string) =>
      [...shares.values()].filter((state) => state.sessionID === sessionID)

    const configuredEndpoint = () => {
      try {
        return normalizeEndpoint(endpoint(pluginOptions))
      } catch {
        return ""
      }
    }

    const sameEndpoint = (left: string, right: string) =>
      normalizeEndpoint(left) === normalizeEndpoint(right)

    const storedEndpoint = (stored: StoredShare, current: string) =>
      normalizeEndpoint(stored.endpoint || endpointFromShareUrl(stored.url) || current)

    const toStored = (state: ShareState): StoredShare => ({
      id: state.id,
      url: state.url,
      expiresAt: state.expiresAt,
      ...(state.updatedAt !== undefined ? { updatedAt: state.updatedAt } : {}),
      privateKey: state.privateKey,
      directory: state.directory,
      kind: state.kind,
      ...(state.endpoint ? { endpoint: state.endpoint } : {}),
    })

    const scanStoredShares = async () => {
      const items: StoredShareItem[] = []
      const legacyKeys: string[] = []
      let after: string | undefined

      // A share can be created from any directory, and the TUI may restart in
      // a different project directory. Scan all share keys.
      for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
        const page = await ctx.storage.scan({ prefix: SHARE_PREFIX, limit: 200, after })
        for (const entry of page.entries) {
          const parsed = parseShareKey(entry.key)
          if (!parsed) continue
          const stored = entry.value as
            | (Partial<StoredShare> & { secret?: string })
            | undefined
          if (stored && !stored.privateKey) {
            // v1 metadata used a shared secret and cannot participate in the
            // signed protocol. Drop it; old remote shares expire on their own.
            if (stored.secret) legacyKeys.push(entry.key)
            continue
          }
          if (
            !stored?.id ||
            !stored.privateKey ||
            !stored.url ||
            typeof stored.expiresAt !== "number"
          ) {
            continue
          }
          items.push({
            key: entry.key,
            sessionID: parsed.sessionID,
            directory: stored.directory ?? parsed.directory,
            kind: parsed.kind,
            stored: { ...(stored as StoredShare), kind: parsed.kind },
          })
        }
        if (!page.next || page.next === after) break
        after = page.next
      }

      for (const key of legacyKeys) {
        try {
          await ctx.storage.remove(key)
        } catch {
          // Best effort. A stale v1 key is ignored by the signed client.
        }
      }

      return items
    }

    const findStoredShare = async (
      sessionID: string,
      kind: ShareKind,
    ): Promise<StoredShareItem | undefined> => {
      const current = configuredEndpoint()
      if (!current) return undefined
      const state = shares.get(stateKey(sessionID, kind))
      if (state) {
        return {
          key: state.storageKey,
          sessionID,
          directory: state.directory,
          kind,
          stored: toStored(state),
        }
      }
      return (await scanStoredShares()).find(
        (item) =>
          item.sessionID === sessionID &&
          item.kind === kind &&
          sameEndpoint(storedEndpoint(item.stored, current), current),
      )
    }

    // Use the session's own project directory when creating a share, not the
    // directory of whichever plugin instance happens to be handling it.
    const readSnapshot = async (sessionID: string, fallbackDirectory: string) => {
      const info = await ctx.session.get({ sessionID })
      const sessionDirectory =
        (info as { location?: { directory?: string } }).location?.directory ??
        fallbackDirectory
      const messages = (await ctx.session.context({ sessionID })) as readonly any[]
      const time = sessionTime(info)
      const persisted = persistedRunning(time)

      // The persisted projector state is authoritative when it is idle.
      // A stale in-memory busy flag must not keep a stopped session running.
      if (persisted === false) busySessions.delete(sessionID)
      const running =
        persisted === false ? false : (busySessions.get(sessionID) ?? persisted)

      return {
        snapshot: normalizeSession(
          ctx.app,
          { directory: sessionDirectory },
          info,
          messages,
          running,
        ),
        sessionDirectory,
        sessionMarker: sessionMarker(time),
      }
    }

    const stopState = (sessionID: string, kind: ShareKind) => {
      const key = stateKey(sessionID, kind)
      const state = shares.get(key)
      if (!state) return
      if (state.timer) clearTimeout(state.timer)
      shares.delete(key)
    }

    const forgetShare = async (sessionID: string, kind: ShareKind, directory?: string) => {
      const state = shares.get(stateKey(sessionID, kind))
      const endpoint = state ? storedEndpoint(state, configuredEndpoint()) : configuredEndpoint()
      const key =
        state?.storageKey ??
        shareKey(endpoint, directory ?? ctx.location.directory, sessionID, kind)
      stopState(sessionID, kind)
      if (!statesForSession(sessionID).length) busySessions.delete(sessionID)
      try {
        await ctx.storage.remove(key)
      } catch (error) {
        console.warn("session-share: failed to remove local share key", error)
      }
    }

    const flush = async (sessionID: string, kind: ShareKind) => {
      const key = stateKey(sessionID, kind)
      const state = shares.get(key)
      if (!state || stopped) return
      if (state.syncing) {
        state.dirty = true
        return
      }
      if (state.timer) {
        clearTimeout(state.timer)
        state.timer = undefined
      }
      state.syncing = true
      state.dirty = false
      try {
        const { snapshot, sessionMarker: marker } = await readSnapshot(
          sessionID,
          state.directory,
        )
        await syncShare(state.id, state.privateKey, snapshot, pluginOptions)
        if (marker !== undefined) {
          const current = shares.get(key)
          if (current) current.lastSyncedMarker = marker
        }
      } catch (error) {
        if (stopped) return
        const status = (error as Error & { status?: number }).status
        if (
          status === 401 ||
          status === 403 ||
          status === 404 ||
          status === 409 ||
          status === 410
        ) {
          await forgetShare(sessionID, kind, state.directory)
          return
        }
        console.warn("session-share sync failed", {
          sessionID,
          kind,
          error: error instanceof Error ? error.message : String(error),
        })
        const current = shares.get(key)
        if (current && !stopped) {
          current.timer = setTimeout(() => void flush(sessionID, kind), 3000)
          current.timer.unref?.()
        }
      } finally {
        state.syncing = false
        if (!stopped && state.dirty) {
          state.dirty = false
          void flush(sessionID, kind)
        }
      }
    }

    const schedule = (sessionID: string, kind: ShareKind, immediate = false) => {
      const key = stateKey(sessionID, kind)
      const state = shares.get(key)
      if (!state || stopped) return
      if (immediate) {
        void flush(sessionID, kind)
        return
      }
      if (state.timer) return
      state.timer = setTimeout(() => void flush(sessionID, kind), 1000)
      state.timer.unref?.()
    }

    const scheduleSession = (sessionID: string, immediate = false) => {
      for (const state of statesForSession(sessionID)) {
        schedule(sessionID, state.kind, immediate)
      }
    }

    // Safety net for a missed or half-open OpenCode event stream. Normal
    // streaming stays event-driven; when the marker advances without a sync,
    // the timer reconciles both idle and still-running sessions.
    const catchUp = async () => {
      if (stopped || catchUpRunning) return
      catchUpRunning = true
      try {
        for (const state of [...shares.values()]) {
          if (stopped) return
          const sessionID = state.sessionID
          const key = stateKey(sessionID, state.kind)
          if (shares.get(key) !== state) continue
          if (state.expiresAt <= Date.now() || state.syncing || state.timer) continue

          const info = await ctx.session.get({ sessionID }).catch(() => undefined)
          if (stopped || !info || shares.get(key) !== state) continue

          const time = sessionTime(info)
          const marker = sessionMarker(time)
          if (needsCatchUp(state.lastSyncedMarker, marker)) {
            console.info("session-share catch-up", {
              sessionID,
              kind: state.kind,
              marker,
              lastSyncedMarker: state.lastSyncedMarker,
            })
            schedule(sessionID, state.kind, true)
          }
        }
      } finally {
        catchUpRunning = false
      }
    }

    const rememberShare = async (
      sessionID: string,
      share: StoredShare,
      kind: ShareKind,
      previousKey?: string,
    ) => {
      const current = configuredEndpoint()
      const { endpoint: existing, ...rest } = share
      const endpoint = normalizeEndpoint(existing || current)
      const stored: StoredShare = {
        ...rest,
        kind,
        ...(endpoint ? { endpoint } : {}),
      }
      const storageKey = shareKey(endpoint, stored.directory, sessionID, kind)
      const key = stateKey(sessionID, kind)
      const previous = shares.get(key)

      await ctx.storage.set(storageKey, stored)

      // Drop a legacy key only for the same server and kind. Another
      // endpoint's or another kind's share must stay in storage so switching
      // back can still reuse it.
      if (previousKey && previousKey !== storageKey) {
        await ctx.storage.remove(previousKey).catch(() => {})
      } else if (
        previous?.storageKey &&
        previous.storageKey !== storageKey &&
        sameEndpoint(storedEndpoint(previous, current), endpoint)
      ) {
        await ctx.storage.remove(previous.storageKey).catch(() => {})
      }

      if (previous?.timer) clearTimeout(previous.timer)
      shares.set(key, {
        ...stored,
        kind,
        sessionID,
        storageKey,
        dirty: false,
        syncing: false,
        lastEventAt: previous?.lastEventAt,
        lastSyncedMarker: previous?.lastSyncedMarker,
      })
    }

    const unshare = async (sessionID: string, kind?: ShareKind) => {
      const kinds: ShareKind[] = kind ? [kind] : ["web", "md"]
      const saved: {
        kind: ShareKind
        found?: { key: string; directory: string; stored: StoredShare }
        directory: string
        key: string
      }[] = []

      for (const targetKind of kinds) {
        const state = shares.get(stateKey(sessionID, targetKind))
        const found = state
          ? {
              key: state.storageKey,
              directory: state.directory,
              stored: toStored(state),
            }
          : await findStoredShare(sessionID, targetKind)
        const directory = state?.directory ?? found?.directory ?? ctx.location.directory
        const endpoint = state ? storedEndpoint(state, configuredEndpoint()) : configuredEndpoint()
        const key =
          state?.storageKey ??
          found?.key ??
          shareKey(endpoint, directory, sessionID, targetKind)
        saved.push({ kind: targetKind, found, directory, key })
        stopState(sessionID, targetKind)
      }
      if (!statesForSession(sessionID).length) busySessions.delete(sessionID)

      try {
        const result = await revokeBySession(sessionID, pluginOptions, kind)
        for (const entry of saved) {
          try {
            await ctx.storage.remove(entry.key)
          } catch (error) {
            // The remote share is already revoked. A leftover local key is
            // harmless and will be dropped the next time it is read.
            console.warn("session-share: failed to remove local share key", error)
          }
        }
        return { revoked: result.revoked }
      } catch (error) {
        const status = (error as Error & { status?: number }).status
        if (status === 410 || status === 404) {
          for (const entry of saved) {
            try {
              await ctx.storage.remove(entry.key)
            } catch {}
          }
          return { revoked: false }
        }

        // Keep the share metadata locally so the user can retry /unshare.
        for (const entry of saved) {
          if (entry.found && entry.found.stored.expiresAt > Date.now()) {
            shares.set(stateKey(sessionID, entry.kind), {
              ...entry.found.stored,
              kind: entry.kind,
              directory: entry.directory,
              sessionID,
              storageKey: entry.key,
              dirty: false,
              syncing: false,
            })
          }
        }
        throw error
      }
    }

    const kindFromInput = (value: unknown): ShareKind => {
      if (value === undefined) return "web"
      if (value === "web" || value === "md") return value
      throw new Error("Invalid share kind")
    }

    const registration = await ctx.rpc.register(SessionShareRpc, {
      prepareShare: async (input) => {
        const { sessionID } = input as { sessionID: string; kind?: ShareKind }
        const kind = kindFromInput((input as { kind?: ShareKind }).kind)
        const found = await findStoredShare(sessionID, kind)
        if (found && found.stored.expiresAt > Date.now()) {
          const key = stateKey(sessionID, kind)
          if (!shares.has(key)) {
            shares.set(key, {
              ...found.stored,
              kind,
              directory: found.directory,
              sessionID,
              storageKey: found.key,
              dirty: false,
              syncing: false,
            })
          }
          // Existing share: answer from local storage immediately; verify in the
          // background so a remote /unshare eventually clears the stale entry.
          void prepareShare(sessionID, pluginOptions, kind)
            .then((existing) => {
              if (!existing) return forgetShare(sessionID, kind, found.directory)
              const state = shares.get(key)
              if (state && (state.url !== existing.url || state.expiresAt !== existing.expiresAt)) {
                state.url = existing.url
                state.expiresAt = existing.expiresAt
                void ctx.storage.set(state.storageKey, toStored(state)).catch(() => {})
              }
            })
            .catch(() => {})
          // /share is an explicit user action: refresh the page with the current
          // session snapshot once. This is not a periodic background sync.
          schedule(sessionID, kind, true)
          return {
            consentRequired: false,
            share: {
              id: found.stored.id,
              url: found.stored.url,
              expiresAt: found.stored.expiresAt,
            },
          }
        }

        const existing = await prepareShare(sessionID, pluginOptions, kind)
        const consent = (await ctx.storage.get(SHARE_CONSENT_KEY)) === true
        if (existing && found) {
          // The local private key is still available. Refresh the fixed expiry
          // from the server rather than creating a new share.
          await rememberShare(
            sessionID,
            {
              ...found.stored,
              kind,
              directory: found.directory,
              url: existing.url,
              expiresAt: existing.expiresAt,
            },
            kind,
            found.key,
          )
          return { consentRequired: false, share: existing }
        }
        // A remote share without a local private key cannot be updated. The
        // next share call creates/updates it with a fresh Ed25519 keypair.
        return { consentRequired: !consent, share: null }
      },
      share: async (input) => {
        const { sessionID, consent } = input as {
          sessionID: string
          consent?: boolean
          kind?: ShareKind
        }
        const kind = kindFromInput((input as { kind?: ShareKind }).kind)
        const existing = await prepareShare(sessionID, pluginOptions, kind)
        const found = await findStoredShare(sessionID, kind)
        if (existing && found) {
          await rememberShare(
            sessionID,
            {
              ...found.stored,
              kind,
              directory: found.directory,
              url: existing.url,
              expiresAt: existing.expiresAt,
            },
            kind,
            found.key,
          )
          schedule(sessionID, kind, true)
          return {
            id: existing.id,
            url: existing.url,
            expiresAt: existing.expiresAt,
          }
        }

        const allowed = (await ctx.storage.get(SHARE_CONSENT_KEY)) === true || consent === true
        if (!allowed) throw new Error("Share consent required")
        if (consent === true) await ctx.storage.set(SHARE_CONSENT_KEY, true)

        const {
          snapshot,
          sessionDirectory,
          sessionMarker: marker,
        } = await readSnapshot(sessionID, ctx.location.directory)
        if (!snapshot.messages.length) {
          throw new Error("Session has no shareable messages yet")
        }
        const compacted = compactForUpload(snapshot, pluginOptions.uploadBudget)
        const keyPair = generateShareKeyPair()
        const result = await createShare(compacted, keyPair.publicKey, pluginOptions, kind)
        const stored: StoredShare = {
          id: result.id,
          url: result.url,
          expiresAt: result.expiresAt,
          privateKey: keyPair.privateKey,
          directory: sessionDirectory,
          kind,
          endpoint: configuredEndpoint() || undefined,
        }
        await rememberShare(sessionID, stored, kind)
        const state = shares.get(stateKey(sessionID, kind))
        if (state && marker !== undefined) state.lastSyncedMarker = marker

        // The initial upload is bounded for latency. If it was compacted, upload
        // the full snapshot once now; this is a one-shot completion, not a
        // periodic background sync. Re-sync when the service supports the
        // running flag so the first snapshot can show live activity.
        if (compacted !== snapshot || busySessions.get(sessionID) === true) {
          schedule(sessionID, kind, true)
        }

        return { id: result.id, url: result.url, expiresAt: result.expiresAt }
      },
      unshare: async (input) => {
        const { sessionID } = input as { sessionID: string; kind?: ShareKind }
        const rawKind = (input as { kind?: ShareKind }).kind
        if (rawKind !== undefined && rawKind !== "web" && rawKind !== "md") {
          throw new Error("Invalid share kind")
        }
        return unshare(sessionID, rawKind)
      },
    })

    const loadShares = async () => {
      const current = configuredEndpoint()
      if (!current) return
      const items = await scanStoredShares()
      for (const item of items) {
        const endpoint = storedEndpoint(item.stored, current)
        if (!sameEndpoint(endpoint, current)) continue
        if (item.stored.expiresAt <= Date.now()) {
          try {
            await ctx.storage.remove(item.key)
          } catch {}
          continue
        }

        // Migrate legacy directory-only keys to endpoint-scoped keys so two
        // servers can keep independent shares for the same session.
        const kind = item.kind
        const stored: StoredShare = { ...item.stored, kind }
        const storageKey = shareKey(endpoint, item.directory, item.sessionID, kind)
        if (storageKey !== item.key) {
          await ctx.storage.set(storageKey, stored)
          await ctx.storage.remove(item.key).catch(() => {})
        }
        shares.set(stateKey(item.sessionID, kind), {
          ...stored,
          kind,
          directory: item.directory,
          sessionID: item.sessionID,
          storageKey,
          dirty: false,
          syncing: false,
        })
      }
    }

    await loadShares()

    // The plugin event stream is live-only, so a reload mid-turn never sees
    // execution.started. Read the persisted busy marker instead of inferring
    // the state from incomplete messages.
    const hydrateRunning = async () => {
      const sessionIDs = [...new Set([...shares.values()].map((state) => state.sessionID))]
      await Promise.all(
        sessionIDs.map(async (sessionID) => {
          const info = await ctx.session.get({ sessionID }).catch(() => undefined)
          const running = persistedRunning(sessionTime(info))
          if (running === true) {
            busySessions.set(sessionID, true)
            scheduleSession(sessionID, true)
          } else if (running === false) {
            // Correct a share that was last uploaded while a turn was running
            // but has since gone idle.
            busySessions.delete(sessionID)
            scheduleSession(sessionID, true)
          }
        }),
      )
    }

    await hydrateRunning()

    void (async () => {
      while (!controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            if (!RELEVANT_EVENTS.has(event.type)) continue
            const data = event.data as Record<string, unknown> | undefined
            const sessionID =
              (typeof data?.sessionID === "string" && data.sessionID) ||
              (typeof (data?.info as Record<string, unknown> | undefined)?.id === "string"
                ? ((data?.info as Record<string, unknown>).id as string)
                : undefined)
            if (!sessionID) continue

            const running = executionRunning(event.type)
            if (running !== undefined) {
              const states = statesForSession(sessionID)
              // Keep true entries for unshared sessions so a share created
              // mid-turn inherits them; drop false entries so the map does not
              // grow with every session that has ever run.
              if (running || states.length) busySessions.set(sessionID, running)
              else busySessions.delete(sessionID)

              const now = Date.now()
              for (const state of states) {
                state.lastEventAt = now
                schedule(sessionID, state.kind, true)
              }
              continue
            }

            if (event.type === "session.deleted") {
              busySessions.delete(sessionID)
              if (statesForSession(sessionID).length) void unshare(sessionID).catch(() => {})
              continue
            }

            const states = statesForSession(sessionID)
            if (!states.length) continue
            const now = Date.now()
            for (const state of states) {
              state.lastEventAt = now
              schedule(sessionID, state.kind, event.type === "session.idle")
            }
          }
        } catch (error) {
          if (!controller.signal.aborted) console.warn("session-share event stream ended", error)
        }
        if (controller.signal.aborted) break
        await new Promise((resolve) => setTimeout(resolve, 3000))
        await hydrateRunning()

        // One-time catch-up after reconnect for shares that were active shortly
        // before the disconnect. The maintenance timer handles idle shares.
        const cutoff = Date.now() - 10 * 60_000
        for (const state of shares.values()) {
          if (state.lastEventAt && state.lastEventAt >= cutoff) {
            schedule(state.sessionID, state.kind)
          }
        }
      }
    })()

    // Event-driven sync is the fast path. This maintenance timer expires local
    // metadata and performs a low-frequency catch-up so a missed or half-open
    // event stream cannot leave a share stale until the next plugin reload.
    const maintenanceTimer = setInterval(() => {
      const current = Date.now()
      for (const state of [...shares.values()]) {
        if (state.expiresAt <= current) {
          void forgetShare(state.sessionID, state.kind, state.directory)
        }
      }
      void catchUp()
    }, 60_000)
    maintenanceTimer.unref?.()

    return async () => {
      stopped = true
      controller.abort()
      clearInterval(maintenanceTimer)
      for (const state of [...shares.values()]) stopState(state.sessionID, state.kind)
      await registration.dispose()
    }
  },
})

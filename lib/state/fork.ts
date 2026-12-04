/**
 * Fork-aware state seeding.
 *
 * OpenCode forks copy the parent's raw transcript, but DCP pruning lives in
 * per-session state (~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json).
 * A fresh fork therefore starts with no prune state and re-sends, at full size,
 * every tool output the parent had been pruning — its first requests can be
 * ~100k tokens larger than the parent's. When a fork initializes with no state
 * file of its own, we seed it from the parent's persisted state and rewrite the
 * message-ID-keyed parts to match the fork's renamed message rows.
 *
 * Key spaces:
 *  - `prune.tools` and block tool IDs are keyed by tool call ID, which the fork
 *    copies verbatim inside assistant message content, so they transplant as-is.
 *    They are still restricted to call IDs present in the fork, because
 *    providers reuse tool call IDs and a stale prune marker must never silence
 *    a brand-new tool call.
 *  - `prune.messages` and the nudge anchor lists are keyed by message ID, which
 *    the fork rewrites to `<forkEventID>_<parentSeq>`. That mapping is rebuilt
 *    by pairing parent and fork context entries on (type, time.created), which
 *    the projector preserves when copying rows.
 */

import type { Logger } from "../logger"
import { loadSessionState, type PersistedSessionState } from "./persistence"

/** Minimal shape of the entries returned by the session context API. */
export interface ContextEntryLike {
    id: string
    type: string
    time: { created: number }
    content?: unknown
}

// Copied rows are named `<forkEventID>_<parentSeq>`; native IDs contain no
// underscore after the `msg_` prefix.
const FORK_COPIED_ID = /^msg_[A-Za-z0-9]+_\d+$/

function entryKey(entry: ContextEntryLike): string {
    return `${entry.type}|${entry.time.created}`
}

/**
 * Map parent message IDs to their copies inside the fork. Pairing relies on
 * copied rows preserving `time.created`; (type, created) pairs that are not
 * unique on the parent side are dropped as ambiguous.
 */
export function buildForkIdMap(
    parentEntries: ContextEntryLike[],
    forkEntries: ContextEntryLike[],
): Record<string, string> {
    const parentByKey = new Map<string, string>()
    const ambiguous = new Set<string>()
    for (const entry of parentEntries) {
        const key = entryKey(entry)
        if (parentByKey.has(key)) {
            ambiguous.add(key)
        } else {
            parentByKey.set(key, entry.id)
        }
    }

    const idMap: Record<string, string> = {}
    for (const entry of forkEntries) {
        if (!FORK_COPIED_ID.test(entry.id)) {
            continue
        }
        const key = entryKey(entry)
        if (ambiguous.has(key)) {
            continue
        }
        const parentId = parentByKey.get(key)
        if (parentId !== undefined) {
            idMap[parentId] = entry.id
        }
    }
    return idMap
}

/** Tool call IDs present in the fork's assistant entries, or null when the
 *  provided entries carry no content to inspect. */
export function collectForkCallIDs(forkEntries: ContextEntryLike[]): Set<string> | null {
    const callIDs = new Set<string>()
    let sawContent = false
    for (const entry of forkEntries) {
        if (entry.type !== "assistant" || !Array.isArray(entry.content)) {
            continue
        }
        sawContent = true
        for (const part of entry.content as Array<Record<string, unknown>>) {
            if (part?.type === "tool" && typeof part.id === "string") {
                callIDs.add(part.id)
            }
        }
    }
    return sawContent ? callIDs : null
}

function mapID(id: string, idMap: Record<string, string>): string {
    return idMap[id] ?? id
}

function mapIDList(ids: unknown, idMap: Record<string, string>): unknown {
    return Array.isArray(ids)
        ? ids.map((id) => (typeof id === "string" ? mapID(id, idMap) : id))
        : ids
}

/**
 * Rewrite every message-ID-keyed part of the parent's persisted state so the
 * keys reference the fork's message rows. IDs with no fork counterpart are
 * left untouched: they never match a fork message, and `syncCompressionBlocks`
 * deactivates blocks whose origin is missing from the current context.
 */
export function remapPersistedState(
    persisted: PersistedSessionState,
    idMap: Record<string, string>,
): PersistedSessionState {
    const remapped: PersistedSessionState = JSON.parse(JSON.stringify(persisted))

    const messages = remapped.prune?.messages
    if (messages) {
        if (messages.byMessageId) {
            messages.byMessageId = Object.fromEntries(
                Object.entries(messages.byMessageId).map(([id, entry]) => [
                    mapID(id, idMap),
                    entry,
                ]),
            )
        }
        if (messages.activeByAnchorMessageId) {
            messages.activeByAnchorMessageId = Object.fromEntries(
                Object.entries(messages.activeByAnchorMessageId).map(([id, blockId]) => [
                    mapID(id, idMap),
                    blockId,
                ]),
            )
        }
        if (messages.blocksById) {
            for (const block of Object.values(messages.blocksById)) {
                block.startId = mapID(block.startId, idMap)
                block.endId = mapID(block.endId, idMap)
                block.anchorMessageId = mapID(block.anchorMessageId, idMap)
                block.compressMessageId = mapID(block.compressMessageId, idMap)
                block.directMessageIds = mapIDList(block.directMessageIds, idMap) as string[]
                block.effectiveMessageIds = mapIDList(
                    block.effectiveMessageIds,
                    idMap,
                ) as string[]
            }
        }
    }

    if (remapped.nudges) {
        for (const anchors of [
            remapped.nudges.contextLimitAnchors,
            remapped.nudges.turnNudgeAnchors,
            remapped.nudges.iterationNudgeAnchors,
        ] as Array<string[] | undefined>) {
            if (Array.isArray(anchors)) {
                for (let i = 0; i < anchors.length; i++) {
                    anchors[i] = mapID(anchors[i] as string, idMap)
                }
            }
        }
    }

    // The parent's display name does not belong to the fork.
    remapped.sessionName = undefined
    return remapped
}

/** Drop pruning marks for tool calls that do not exist in the fork. */
export function restrictToolsToCallIDs(
    persisted: PersistedSessionState,
    callIDs: Set<string> | null,
): PersistedSessionState {
    if (!callIDs || !persisted.prune?.tools) {
        return persisted
    }
    persisted.prune.tools = Object.fromEntries(
        Object.entries(persisted.prune.tools).filter(([callID]) => callIDs.has(callID)),
    )
    return persisted
}

/**
 * Load the parent's persisted state and transplant it for the fork.
 * Returns null when the parent has no usable state (DCP never ran there, or
 * compaction already reset it), leaving the fork to initialize empty.
 */
export async function loadTransplantedForkState(input: {
    parentSessionID: string
    forkEntries: ContextEntryLike[]
    getParentEntries: () => Promise<ContextEntryLike[]>
    logger: Logger
}): Promise<PersistedSessionState | null> {
    const parentState = await loadSessionState(input.parentSessionID, input.logger)
    if (!parentState) {
        return null
    }

    const parentEntries = await input.getParentEntries()
    const idMap = buildForkIdMap(parentEntries, input.forkEntries)
    const transplanted = restrictToolsToCallIDs(
        remapPersistedState(parentState, idMap),
        collectForkCallIDs(input.forkEntries),
    )

    input.logger.info("Seeded fork state from parent", {
        parentSessionID: input.parentSessionID,
        mappedMessages: Object.keys(idMap).length,
        prunedTools: Object.keys(transplanted.prune?.tools ?? {}).length,
        compressionBlocks: Object.keys(transplanted.prune?.messages?.blocksById ?? {}).length,
        totalPruneTokens: transplanted.stats?.totalPruneTokens ?? 0,
    })
    return transplanted
}

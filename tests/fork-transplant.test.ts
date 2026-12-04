import assert from "node:assert/strict"
import test from "node:test"
import {
    buildForkIdMap,
    collectForkCallIDs,
    remapPersistedState,
    restrictToolsToCallIDs,
    type ContextEntryLike,
} from "../lib/state/fork"
import type { PersistedSessionState } from "../lib/state/persistence"

function parentState(): PersistedSessionState {
    return {
        sessionName: "Parent session",
        manualMode: false,
        prune: {
            tools: { "call-old": 120, "call-post-fork": 55 },
            messages: {
                byMessageId: {
                    "msg_parent_user_1": { tokenCount: 10, allBlockIds: [1], activeBlockIds: [1] },
                },
                blocksById: {
                    "1": {
                        blockId: 1,
                        runId: 1,
                        active: true,
                        deactivatedByUser: false,
                        compressedTokens: 500,
                        summaryTokens: 50,
                        durationMs: 100,
                        topic: "exploration",
                        startId: "msg_parent_user_1",
                        endId: "msg_parent_assistant_1",
                        anchorMessageId: "msg_parent_user_1",
                        compressMessageId: "msg_parent_assistant_1",
                        compressCallId: "call-compress",
                        includedBlockIds: [],
                        consumedBlockIds: [],
                        parentBlockIds: [],
                        directMessageIds: ["msg_parent_user_1", "msg_parent_assistant_1"],
                        directToolIds: ["call-old"],
                        effectiveMessageIds: ["msg_parent_user_1"],
                        effectiveToolIds: ["call-old"],
                        createdAt: 1000,
                        summary: "summary text",
                    },
                },
                activeBlockIds: [1],
                activeByAnchorMessageId: { msg_parent_user_1: 1 },
                nextBlockId: 2,
                nextRunId: 2,
            },
        },
        nudges: {
            contextLimitAnchors: ["msg_parent_user_1"],
            turnNudgeAnchors: ["msg_parent_assistant_1"],
            iterationNudgeAnchors: [],
        },
        stats: { pruneTokenCounter: 0, totalPruneTokens: 88963 },
        lastUpdated: "2026-12-04T00:00:00.000Z",
    }
}

test("buildForkIdMap pairs copied fork entries with parent entries by type and time", () => {
    const parent: ContextEntryLike[] = [
        { id: "msg_parent_user_1", type: "user", time: { created: 100 } },
        { id: "msg_parent_assistant_1", type: "assistant", time: { created: 200 } },
        { id: "msg_parent_only", type: "user", time: { created: 900 } }, // added after the fork
    ]
    const fork: ContextEntryLike[] = [
        { id: "msg_forkevent_1", type: "user", time: { created: 100 } },
        { id: "msg_forkevent_2", type: "assistant", time: { created: 200 } },
        { id: "msg_fork_notice_ses_fork", type: "synthetic", time: { created: 300 } },
        { id: "msg_native_new", type: "user", time: { created: 400 } },
    ]

    const map = buildForkIdMap(parent, fork)

    assert.deepEqual(map, {
        msg_parent_user_1: "msg_forkevent_1",
        msg_parent_assistant_1: "msg_forkevent_2",
    })
})

test("buildForkIdMap drops ambiguous parent pairings and unmatched copies", () => {
    const parent: ContextEntryLike[] = [
        { id: "msg_dup_a", type: "user", time: { created: 100 } },
        { id: "msg_dup_b", type: "user", time: { created: 100 } },
        { id: "msg_ok", type: "user", time: { created: 200 } },
    ]
    const fork: ContextEntryLike[] = [
        { id: "msg_forkevt_1", type: "user", time: { created: 100 } }, // ambiguous on parent side
        { id: "msg_forkevt_2", type: "user", time: { created: 200 } },
        { id: "msg_forkevt_3", type: "user", time: { created: 333 } }, // parent compacted it away
    ]

    const map = buildForkIdMap(parent, fork)

    assert.deepEqual(map, { msg_ok: "msg_forkevt_2" })
})

test("collectForkCallIDs extracts tool call IDs from copied assistant content", () => {
    const fork: ContextEntryLike[] = [
        {
            id: "msg_forkevt_1",
            type: "assistant",
            time: { created: 100 },
            content: [
                { type: "text", text: "hi" },
                { type: "tool", id: "call-old", name: "read", state: {} },
                { type: "tool", id: "call-compress", name: "compress", state: {} },
            ],
        },
        { id: "msg_forkevt_2", type: "user", time: { created: 200 } },
    ]

    assert.deepEqual([...collectForkCallIDs(fork)!], ["call-old", "call-compress"])
    assert.equal(collectForkCallIDs([{ id: "a", type: "user", time: { created: 1 } }]), null)
})

test("remapPersistedState rewrites message IDs and keeps tool IDs untouched", () => {
    const idMap: Record<string, string> = {
        msg_parent_user_1: "msg_forkevt_1",
        msg_parent_assistant_1: "msg_forkevt_2",
    }
    const source = parentState()
    const remapped = remapPersistedState(source, idMap)

    assert.deepEqual(Object.keys(remapped.prune.messages!.byMessageId!), ["msg_forkevt_1"])
    assert.deepEqual(Object.keys(remapped.prune.messages!.activeByAnchorMessageId!), [
        "msg_forkevt_1",
    ])

    const block = remapped.prune.messages!.blocksById!["1"]
    assert.equal(block.startId, "msg_forkevt_1")
    assert.equal(block.endId, "msg_forkevt_2")
    assert.equal(block.anchorMessageId, "msg_forkevt_1")
    assert.equal(block.compressMessageId, "msg_forkevt_2")
    assert.deepEqual(block.directMessageIds, ["msg_forkevt_1", "msg_forkevt_2"])
    assert.deepEqual(block.effectiveMessageIds, ["msg_forkevt_1"])
    assert.deepEqual(block.directToolIds, ["call-old"])
    assert.equal(block.compressCallId, "call-compress")

    assert.deepEqual(remapped.nudges.contextLimitAnchors, ["msg_forkevt_1"])
    assert.deepEqual(remapped.nudges.turnNudgeAnchors, ["msg_forkevt_2"])

    assert.equal(remapped.sessionName, undefined)
    assert.equal(remapped.stats.totalPruneTokens, 88963)

    // The source object must not be mutated.
    assert.equal(source.prune.messages!.blocksById!["1"].startId, "msg_parent_user_1")
    assert.equal(source.sessionName, "Parent session")
})

test("remapPersistedState passes unmapped IDs through unchanged", () => {
    const remapped = remapPersistedState(parentState(), {})
    assert.deepEqual(Object.keys(remapped.prune.messages!.byMessageId!), ["msg_parent_user_1"])
})

test("restrictToolsToCallIDs drops prune marks for calls missing from the fork", () => {
    const restricted = restrictToolsToCallIDs(parentState(), new Set(["call-old"]))
    assert.deepEqual(restricted.prune.tools, { "call-old": 120 })

    // Without call-ID information the map stays intact.
    assert.equal(Object.keys(restrictToolsToCallIDs(parentState(), null).prune.tools!).length, 2)
})

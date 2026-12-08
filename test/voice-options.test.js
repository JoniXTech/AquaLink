// player.voiceOptions: extra fields in the voice state aqualink sends the
// node. Real Aqua, Node, Rest, Connection and AquaRecovery; only each node's
// HTTP send is stubbed, so every voice PATCH below is what a node would get.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const repo = process.env.AQUALINK || require('node:path').join(__dirname, '..')
const { Aqua } = require(`${repo}/build/index.js`)
const Node = require(`${repo}/build/structures/Node.js`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const FLUSH = 80
const NO_DAVE = { maxDaveProtocolVersion: 0 }
const STANDARD = ['channelId', 'endpoint', 'resuming', 'sessionId', 'token']

function setup() {
  const client = { id: '9', user: { id: '9' } }
  const aqua = new Aqua(client, [{ name: 'unused', host: 'x', port: 1 }], {
    send: () => {},
    failoverOptions: { cooldownTime: 0, retryDelay: 10 }
  })
  aqua.clientId = '9'
  aqua.initiated = true
  aqua.on('error', () => {})
  aqua.on('debug', () => {})

  const sent = []
  const nodes = {}
  function addNode(name, score) {
    const node = new Node(
      aqua,
      { name, host: `${name}.test`, port: 1, auth: 'x' },
      aqua.options
    )
    node.players = new Set()
    node.connected = true
    node.sessionId = `s-${name}`
    node.rest.setSessionId(node.sessionId)
    node.rest._send = async (method, path, payload) => {
      sent.push({
        node: name,
        method,
        guildId: /\/players\/(\d+)/.exec(path)?.[1],
        body: typeof payload === 'string' ? JSON.parse(payload) : payload
      })
      return {}
    }
    node.rest._limiter = { run: (_lane, fn) => fn() }
    node.connect = async () => {}
    aqua.nodeMap.set(name, node)
    aqua._failoverState[name] = {
      connected: true,
      failoverInProgress: false,
      attempts: 0,
      lastAttempt: 0
    }
    node._score = score
    nodes[name] = node
    return node
  }
  aqua.scoreNode = (node) => node._score

  // Discord's two voice events for the bot in `guildId`.
  const voiceUp = (guildId, channel = 'v') => {
    aqua.updateVoiceState({
      t: 'VOICE_STATE_UPDATE',
      d: {
        guild_id: guildId,
        user_id: '9',
        session_id: `sess-${guildId}`,
        channel_id: channel
      }
    })
    aqua.updateVoiceState({
      t: 'VOICE_SERVER_UPDATE',
      d: {
        guild_id: guildId,
        token: `tok-${guildId}`,
        endpoint: 'c-abc01.discord.media'
      }
    })
  }
  const voicePatches = (guildId, node) =>
    sent.filter(
      (r) =>
        r.method === 'PATCH' &&
        r.guildId === guildId &&
        r.body?.voice &&
        (!node || r.node === node)
    )
  return { aqua, nodes, addNode, sent, voiceUp, voicePatches }
}

describe('voiceOptions', () => {
  it('without the option the voice payload is unchanged', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    t.aqua.createConnection({ guildId: '1', voiceChannel: 'v' })
    t.voiceUp('1')
    await sleep(FLUSH)
    const [patch] = t.voicePatches('1')
    assert.ok(patch)
    assert.deepEqual(Object.keys(patch.body.voice).sort(), STANDARD)
    assert.equal(patch.body.voice.channelId, 'v')
  })

  it('a createConnection option goes into the voice payload', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    const p = t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    assert.deepEqual(p.voiceOptions, NO_DAVE)
    t.voiceUp('1')
    await sleep(FLUSH)
    const patches = t.voicePatches('1')
    assert.equal(patches.length, 1)
    assert.equal(patches[0].body.voice.maxDaveProtocolVersion, 0)
    assert.equal(patches[0].body.voice.channelId, 'v')
    assert.equal(patches[0].body.voice.token, 'tok-1')
  })

  it('set on the player before Discord answers, it is in the first update', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    const p = t.aqua.createConnection({ guildId: '1', voiceChannel: 'v' })
    p.voiceOptions = NO_DAVE
    t.voiceUp('1')
    await sleep(FLUSH)
    assert.equal(t.voicePatches('1')[0].body.voice.maxDaveProtocolVersion, 0)
  })

  it('set while an update waits to go out, that update carries it', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    const p = t.aqua.createConnection({ guildId: '1', voiceChannel: 'v' })
    t.voiceUp('1')
    p.voiceOptions = NO_DAVE
    await sleep(FLUSH)
    const patches = t.voicePatches('1')
    assert.equal(patches.length, 1)
    assert.equal(patches[0].body.voice.maxDaveProtocolVersion, 0)
  })

  it('no extra update: setting it alone sends nothing, the same value is no change', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    const p = t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    t.voiceUp('1')
    await sleep(FLUSH)
    p.connected = true
    assert.equal(t.voicePatches('1').length, 1)

    p.voiceOptions = { maxDaveProtocolVersion: 0 }
    p.connection.resendVoiceUpdate()
    t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    await sleep(FLUSH)
    assert.equal(t.voicePatches('1').length, 1, 'unchanged: deduped')

    p.voiceOptions = { maxDaveProtocolVersion: 1 }
    await sleep(FLUSH)
    assert.equal(t.voicePatches('1').length, 1, 'a change alone sends nothing')

    p.connection.resendVoiceUpdate()
    await sleep(FLUSH)
    const patches = t.voicePatches('1')
    assert.equal(patches.length, 2, 'the next update is not taken for a repeat')
    assert.equal(patches[1].body.voice.maxDaveProtocolVersion, 1)
  })

  it('null or {} clears it; reserved fields and non-objects are refused', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    const p = t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    for (const bad of [
      { channelId: 'x' },
      { token: 'x' },
      { sessionId: 'x' },
      { endpoint: 'x' },
      { resuming: true },
      [1],
      'x',
      0
    ]) {
      assert.throws(() => (p.voiceOptions = bad), TypeError)
    }
    assert.deepEqual(p.voiceOptions, NO_DAVE, 'a refused value changes nothing')
    p.voiceOptions = {}
    assert.equal(p.voiceOptions, null)
    p.voiceOptions = NO_DAVE
    p.voiceOptions = null
    assert.equal(p.voiceOptions, null)
    t.voiceUp('1')
    await sleep(FLUSH)
    const [patch] = t.voicePatches('1')
    assert.deepEqual(Object.keys(patch.body.voice).sort(), STANDARD)
  })

  it('is a copy: changing the caller object later does not change the player', () => {
    const t = setup()
    t.addNode('alpha', 1)
    const mine = { maxDaveProtocolVersion: 0 }
    const p = t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: mine
    })
    mine.maxDaveProtocolVersion = 1
    assert.equal(p.voiceOptions.maxDaveProtocolVersion, 0)
    assert.ok(Object.isFrozen(p.voiceOptions))
  })

  it('stays with its guild: another guild on the same pool gets none', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    t.voiceUp('1')
    await sleep(FLUSH)
    t.aqua.createConnection({ guildId: '2', voiceChannel: 'w' })
    t.voiceUp('2', 'w')
    await sleep(FLUSH)
    assert.equal(t.voicePatches('1')[0].body.voice.maxDaveProtocolVersion, 0)
    const [other] = t.voicePatches('2')
    assert.deepEqual(Object.keys(other.body.voice).sort(), STANDARD)
  })

  it('createConnection on an existing player sets it (a move into a Stage)', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    const p = t.aqua.createConnection({ guildId: '1', voiceChannel: 'v' })
    t.voiceUp('1')
    await sleep(FLUSH)
    const again = t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'stage',
      voiceOptions: NO_DAVE
    })
    assert.equal(again, p)
    t.voiceUp('1', 'stage')
    await sleep(FLUSH)
    const patches = t.voicePatches('1')
    assert.equal(patches.length, 2)
    assert.equal(patches[1].body.voice.channelId, 'stage')
    assert.equal(patches[1].body.voice.maxDaveProtocolVersion, 0)

    // Back to a voice channel without the option: the player keeps it
    // unless the host says otherwise.
    t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: null
    })
    t.voiceUp('1')
    await sleep(FLUSH)
    const last = t.voicePatches('1').at(-1)
    assert.equal(last.body.voice.channelId, 'v')
    assert.equal('maxDaveProtocolVersion' in last.body.voice, false)

    // Same channel: no rejoin, but the value is still the host's to set.
    const count = t.voicePatches('1').length
    t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    await sleep(FLUSH)
    assert.deepEqual(p.voiceOptions, NO_DAVE)
    assert.equal(t.voicePatches('1').length, count, 'and nothing is sent')
  })

  it('the resume PATCH of a voice recovery carries it', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    const p = t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    t.voiceUp('1')
    await sleep(FLUSH)
    const before = t.voicePatches('1').length
    assert.equal(await p.connection.attemptResume(), true)
    const patches = t.voicePatches('1')
    assert.equal(patches.length, before + 1)
    assert.equal(patches.at(-1).body.voice.maxDaveProtocolVersion, 0)
    assert.equal(patches.at(-1).body.voice.channelId, 'v')
  })

  it('survives a move to another node', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    t.addNode('beta', 2)
    t.aqua.createPlayer(t.nodes.alpha, {
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    t.voiceUp('1')
    await sleep(FLUSH)
    const moved = await t.aqua.movePlayerToNode('1', t.nodes.beta)
    assert.equal(moved.nodes, t.nodes.beta)
    assert.deepEqual(moved.voiceOptions, NO_DAVE)
    await sleep(FLUSH)
    const [patch] = t.voicePatches('1', 'beta')
    assert.ok(patch, 'the new node got the voice state')
    assert.equal(patch.body.voice.maxDaveProtocolVersion, 0)
    assert.equal(patch.body.voice.channelId, 'v')
  })

  it('survives failover and an in-place rebuild', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    t.addNode('beta', 2)
    t.aqua.createPlayer(t.nodes.alpha, {
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    t.voiceUp('1')
    await sleep(FLUSH)
    t.nodes.alpha.connected = false
    await t.aqua.handleNodeFailover(t.nodes.alpha)
    await sleep(FLUSH)
    const failed = t.aqua.players.get('1')
    assert.equal(failed.nodes, t.nodes.beta)
    assert.deepEqual(failed.voiceOptions, NO_DAVE)
    assert.equal(
      t.voicePatches('1', 'beta').at(-1).body.voice.maxDaveProtocolVersion,
      0
    )

    const rebuilt = await t.aqua.rebuildPlayer('1')
    assert.notEqual(rebuilt, failed)
    assert.deepEqual(rebuilt.voiceOptions, NO_DAVE)
  })

  it('survives a restart: saved in the snapshot, restored and adopted', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    const p = t.aqua.createPlayer(t.nodes.alpha, {
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    const plain = t.aqua.createPlayer(t.nodes.alpha, {
      guildId: '2',
      voiceChannel: 'w'
    })
    const saved = JSON.parse(JSON.stringify(t.aqua._serializePlayer(p)))
    const savedPlain = JSON.parse(
      JSON.stringify(t.aqua._serializePlayer(plain))
    )
    assert.deepEqual(saved.vo, NO_DAVE)
    assert.equal('vo' in savedPlain, false, 'nothing written when unset')

    await t.aqua.destroyPlayer('1')
    await t.aqua._recovery.restorePlayer(saved, t.nodes.alpha)
    const restored = t.aqua.players.get('1')
    assert.notEqual(restored, p)
    assert.deepEqual(restored.voiceOptions, NO_DAVE)

    await t.aqua.destroyPlayer('1')
    await t.aqua._recovery._adoptResumedPlayer('1', saved, {
      node: t.nodes.alpha,
      remote: null,
      asked: null
    })
    assert.deepEqual(t.aqua.players.get('1').voiceOptions, NO_DAVE)

    const broken = t.aqua._recovery._serializeBrokenPlayer(
      t.aqua.players.get('1'),
      'alpha',
      Date.now()
    )
    assert.deepEqual(broken.vo, NO_DAVE)
  })
})

// The voice PATCH a node gets on a join, a move and a failover: aqualink's
// own fields, plus the player's voiceOptions when it has any. Real Aqua,
// Node, Rest, Connection and AquaRecovery; only each node's HTTP send is
// stubbed.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const repo = process.env.AQUALINK || require('node:path').join(__dirname, '..')
const { Aqua } = require(`${repo}/build/index.js`)
const Node = require(`${repo}/build/structures/Node.js`)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const FLUSH = 80

function setup() {
  const client = { id: '9', user: { id: '9' } }
  const aqua = new Aqua(client, [{ name: 'unused', host: 'x', port: 1 }], {
    send: () => {},
    failoverOptions: { cooldownTime: 0, retryDelay: 10, linkGraceMs: 0 }
  })
  aqua.clientId = '9'
  aqua.initiated = true
  aqua.on('error', () => {})
  aqua.on('debug', () => {})

  const sent = []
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
    node._score = score
    return node
  }
  aqua.scoreNode = (node) => node._score

  const voiceUp = (guildId) => {
    aqua.updateVoiceState({
      t: 'VOICE_STATE_UPDATE',
      d: {
        guild_id: guildId,
        user_id: '9',
        session_id: `sess-${guildId}`,
        channel_id: 'v'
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
  const voicePatches = (node) =>
    sent.filter(
      (r) => r.method === 'PATCH' && r.body?.voice && r.node === node
    )
  return { aqua, addNode, sent, voiceUp, voicePatches }
}

const NO_DAVE = { maxDaveProtocolVersion: 0 }
const expected = (resuming, options = {}) => ({
  voice: {
    ...options,
    token: 'tok-1',
    endpoint: 'c-abc01.discord.media',
    sessionId: 'sess-1',
    channelId: 'v',
    resuming
  },
  volume: 100
})

// Moved to beta, then failed over to gamma: each new node's voice PATCH.
async function moveAndFailOver(t, voiceOptions) {
  const alpha = t.addNode('alpha', 1)
  const beta = t.addNode('beta', 2)
  const gamma = t.addNode('gamma', 3)
  t.aqua.createConnection({ guildId: '1', voiceChannel: 'v', voiceOptions })
  t.voiceUp('1')
  await sleep(FLUSH)
  await t.aqua.movePlayerToNode('1', beta, 'test')
  await sleep(FLUSH)
  const [moved] = t.voicePatches('beta')

  alpha.connected = false
  beta.connected = false
  beta._moveLinkPlayers('node_down')
  const until = Date.now() + 2000
  while (!t.voicePatches('gamma').length && Date.now() < until)
    await sleep(5)
  const [failedOver] = t.voicePatches('gamma')
  assert.equal(t.aqua.players.get('1').nodes, gamma)
  return { moved, failedOver }
}

describe('the voice payload', () => {
  it('a join without voiceOptions sends only aqualink fields', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    const p = t.aqua.createConnection({ guildId: '1', voiceChannel: 'v' })
    assert.equal(p.voiceOptions, null)
    t.voiceUp('1')
    await sleep(FLUSH)
    const patches = t.voicePatches('alpha')
    assert.equal(patches.length, 1)
    assert.deepEqual(patches[0].body, expected(false))
  })

  it('a join with voiceOptions adds exactly its fields', async () => {
    const t = setup()
    t.addNode('alpha', 1)
    t.aqua.createConnection({
      guildId: '1',
      voiceChannel: 'v',
      voiceOptions: NO_DAVE
    })
    t.voiceUp('1')
    await sleep(FLUSH)
    const patches = t.voicePatches('alpha')
    assert.equal(patches.length, 1)
    assert.deepEqual(patches[0].body, expected(false, NO_DAVE))
  })

  it('a move and a failover send the same payload to the new node', async () => {
    const { moved, failedOver } = await moveAndFailOver(setup())
    assert.deepEqual(moved.body, expected(true))
    assert.ok(failedOver, 'no voice PATCH on gamma')
    assert.deepEqual(failedOver.body, expected(true))
  })

  it('a move and a failover carry voiceOptions to the new node', async () => {
    const { moved, failedOver } = await moveAndFailOver(setup(), NO_DAVE)
    assert.deepEqual(moved.body, expected(true, NO_DAVE))
    assert.ok(failedOver, 'no voice PATCH on gamma')
    assert.deepEqual(failedOver.body, expected(true, NO_DAVE))
  })
})

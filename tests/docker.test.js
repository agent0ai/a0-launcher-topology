const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { test } = require('node:test');

const { teamDocker } = require('../shell/docker');
const { NETWORK_LABELS, NETWORK_NAME } = require('../shell/graph');

function networkOf(inspect, more = {}) {
  return teamDocker({ docker: { getNetwork: () => ({ inspect: async () => inspect, ...more }), ...more.docker } });
}

test('a network of someone else with the same name is left alone', async () => {
  const foreign = networkOf({ Id: 'x', Name: NETWORK_NAME, Labels: {} }, { remove: () => assert.fail('not ours') });
  await assert.rejects(foreign.ensureNetwork(), { code: 'NETWORK_CONFLICT' });
  await assert.rejects(foreign.removeNetwork(), { code: 'NETWORK_CONFLICT' });
});

test('an Instance already on the network keeps its place, but not under another name', async () => {
  const docker = {
    getContainer: () => ({ inspect: async () => ({ NetworkSettings: { Networks: { n: { NetworkID: 'net', Aliases: ['a0-abc'] } } } }) })
  };
  const tools = networkOf(
    { Id: 'net', Name: NETWORK_NAME, Labels: NETWORK_LABELS, Containers: { abc: { Name: 'a' } } },
    { connect: () => assert.fail('already attached'), docker }
  );
  assert.equal(await tools.attach('abc', 'a0-abc'), false);
  await assert.rejects(tools.attach('abc', 'a0-other'), { code: 'NETWORK_ALIAS_CONFLICT' });
});

test('an error never repeats the access token in an address', async () => {
  const exec = async () => { throw new Error('refused http://a0-b/a2a/t-secret123/x'); };
  const tools = teamDocker({ docker: { getContainer: () => ({ exec }) } });
  await assert.rejects(tools.probe('abc', 'http://a0-b/a2a/t-secret123/x'), (error) => !error.message.includes('secret123'));
});

test('an endless answer is cut off', async () => {
  const exec = async () => ({ start: async () => Readable.from((function* () { for (;;) yield Buffer.alloc(65536); })()), inspect: async () => ({ ExitCode: 0 }) });
  const tools = teamDocker({ docker: { getContainer: () => ({ exec }) } });
  await assert.rejects(tools.probe('abc', 'http://a0-b/'), { code: 'TOPOLOGY_OUTPUT_TOO_LARGE' });
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {buildDnd5eRuntime} from '../src/build.mjs';
import {executeFullSource} from './full-host-fixture.mjs';

const MODULE_ID = 'arcane-dnd5e-2014-automation';
const STATUS_ID = 'arcane-bardic-inspiration';
const built = await buildDnd5eRuntime();

function bardicActor(id, {level = 5, itemIdentifier = 'bardic-inspiration', itemLevels} = {}) {
  const itemUpdates = [];
  const item = {
    name: 'Bardic Inspiration',
    img: 'icons/skills/affiliations/aura-buff-bard-yellow.webp',
    uuid: `Actor.${id}.Item.bardic-inspiration`,
    type: itemIdentifier === 'bardic-inspiration' ? 'feat' : 'class',
    system: {
      identifier: itemIdentifier,
      uses: {max: 3, spent: 0},
      ...(itemLevels === undefined ? {} : {levels: itemLevels}),
    },
    update: async updates => itemUpdates.push(updates),
  };
  const created = [];
  const actor = {
    id,
    uuid: `Actor.${id}`,
    name: `${id.charAt(0).toUpperCase()}${id.slice(1)}`,
    documentName: 'Actor',
    items: [item],
    effects: [],
    system: {classes: itemLevels === undefined ? {bard: {levels: level}} : {}},
    createEmbeddedDocuments: async (_collection, documents) => {
      created.push(...documents);
      const effects = documents.map((data, index) => ({
        id: `effect-${created.length}-${index}`,
        name: data.name,
        flags: data.flags,
        getFlag: (scope, key) => data.flags?.[scope]?.[key],
      }));
      actor.effects.push(...effects);
      return effects;
    },
    deleteEmbeddedDocuments: async (_collection, ids) => {
      actor.effects = actor.effects.filter(effect => !ids.includes(effect.id));
      return ids;
    },
  };
  return {actor, item, created, itemUpdates};
}

function tokenFor(actor) {
  return {
    id: `token-${actor.id}`,
    name: actor.name,
    actor,
    document: {id: `token-${actor.id}`, uuid: `Scene.scene.Token.${actor.id}`, actorId: actor.id},
  };
}

function workflowFor({source, target, targets, item, activity, aborted = false}) {
  return {
    aborted,
    actor: source.actor,
    item: item ?? source.item,
    ...(activity === undefined ? {} : {activity}),
    targets: new Set(targets ?? (target ? [tokenFor(target.actor)] : [])),
  };
}

async function triggerRollComplete(host, workflow) {
  const callbacks = [...host.hooks.values()]
    .filter(hook => hook.name === 'midi-qol.RollComplete')
    .map(hook => hook.callback);
  for (const callback of callbacks) {
    const result = callback(workflow);
    if (result && typeof result.then === 'function') await result;
  }
  if (workflow?.__arcaneCompilerRuntimeCompletion) {
    await workflow.__arcaneCompilerRuntimeCompletion;
  }
}

async function setupHost() {
  const {host} = await executeFullSource(built.source);
  const source = bardicActor('bard');
  const target = bardicActor('target', {itemIdentifier: 'unrelated-item', level: 1});
  host.game.actors = new Map([
    [source.actor.id, source.actor],
    [target.actor.id, target.actor],
  ]);
  return {host, source, target};
}

test('RollComplete grants Bardic Inspiration to one non-self target without consuming a second use', async () => {
  const {host, source, target} = await setupHost();
  const workflow = workflowFor({source, target});

  await triggerRollComplete(host, workflow);

  assert.equal(target.created.length, 1);
  const effect = target.created[0];
  assert.equal(effect.name, 'Bardic Inspiration');
  assert.equal(effect.flags[MODULE_ID].bardicInspiration, true);
  assert.equal(effect.flags[MODULE_ID].die, '1d8');
  assert.equal(effect.flags[MODULE_ID].sourceActorUuid, 'Actor.bard');
  assert.equal(effect.flags[MODULE_ID].sourceName, 'Bard');
  assert.equal(effect.duration.seconds, 600);
  assert.deepEqual([...effect.statuses], [STATUS_ID]);
  assert.equal(source.itemUpdates.length, 0);
  assert.equal(source.item.system.uses.spent, 0);
});

test('RollComplete reads the item from workflow.activity when workflow.item is absent', async () => {
  const {host, source, target} = await setupHost();
  const workflow = workflowFor({source, target});
  delete workflow.item;
  workflow.activity = {item: source.item};

  await triggerRollComplete(host, workflow);

  assert.equal(target.created.length, 1);
  assert.equal(target.created[0].flags[MODULE_ID].bardicInspiration, true);
});

test('Bardic Inspiration die scales with Bard levels 1/5/10/15', async () => {
  const cases = [1, 5, 10, 15];
  const expected = ['1d6', '1d8', '1d10', '1d12'];
  for (const [index, level] of cases.entries()) {
    const {host, source} = await setupHost();
    source.actor.system.classes.bard.levels = level;
    const target = bardicActor(`target-${level}`, {itemIdentifier: 'unrelated-item', level: 1});
    host.game.actors.set(target.actor.id, target.actor);

    await triggerRollComplete(host, workflowFor({source, target}));
    assert.equal(target.created[0].flags[MODULE_ID].die, expected[index], `level ${level}`);
  }
});

test('Bardic Inspiration die also reads a Bard class item when system classes are absent', async () => {
  const {host, source, target} = await setupHost();
  source.actor.system = {};
  source.actor.items.push({
    name: 'Bard',
    type: 'class',
    system: {identifier: 'bard', levels: 10},
  });

  await triggerRollComplete(host, workflowFor({source, target}));

  assert.equal(target.created[0].flags[MODULE_ID].die, '1d10');
});

test('RollComplete skips aborted, self, empty, multi-target, non-bardic and modern ruleset cases', async () => {
  {
    const {host, source, target} = await setupHost();
    await triggerRollComplete(host, workflowFor({source, target, aborted: true}));
    assert.equal(target.created.length, 0, 'aborted');
  }
  {
    const {host, source} = await setupHost();
    const selfTarget = {actor: source.actor};
    await triggerRollComplete(host, workflowFor({source, targets: [selfTarget]}));
    assert.equal(source.created.length, 0, 'self target');
  }
  {
    const {host, source} = await setupHost();
    await triggerRollComplete(host, workflowFor({source, targets: []}));
    assert.equal(source.created.length, 0, 'zero targets');
  }
  {
    const {host, source, target} = await setupHost();
    const second = bardicActor('second', {itemIdentifier: 'unrelated-item', level: 1});
    host.game.actors.set(second.actor.id, second.actor);
    await triggerRollComplete(host, workflowFor({
      source,
      targets: [tokenFor(target.actor), tokenFor(second.actor)],
    }));
    assert.equal(target.created.length, 0, 'two targets');
    assert.equal(second.created.length, 0, 'two targets');
  }
  {
    const {host, source, target} = await setupHost();
    const otherItem = {...source.item, system: {...source.item.system, identifier: 'vicious-mockery'}};
    await triggerRollComplete(host, workflowFor({source, target, item: otherItem}));
    assert.equal(target.created.length, 0, 'non-bardic item');
  }
  {
    const {host, source, target} = await setupHost();
    host.game.settings.get = (scope, key) => (
      scope === 'dnd5e' && key === 'rulesVersion' ? 'modern' : undefined
    );
    await triggerRollComplete(host, workflowFor({source, target}));
    assert.equal(target.created.length, 0, 'modern ruleset');
  }
});

test('the completeItemUse post-use chain and RollComplete hook grant only once for the same workflow', async () => {
  const {host, source, target} = await setupHost();
  let completeCalls = 0;
  const workflow = workflowFor({source, target});
  workflow.workflowOptions = {};
  host.context.MidiQOL = {
    completeItemUse: async () => {
      completeCalls += 1;
      return workflow;
    },
  };
  host.api().patchMidiCompleteItemUse();

  await host.context.MidiQOL.completeItemUse(source.item, {}, {}, {});
  assert.equal(completeCalls, 1);
  assert.equal(target.created.length, 1);

  await triggerRollComplete(host, workflow);

  assert.equal(target.created.length, 1);
  assert.equal(target.actor.effects.filter(effect =>
    effect.getFlag(MODULE_ID, 'bardicInspiration')
  ).length, 1);
});

test('RollComplete replaces a pre-existing Bardic Inspiration effect on the target', async () => {
  const {host, source, target} = await setupHost();
  target.actor.effects.push({
    id: 'old-bardic',
    name: 'Bardic Inspiration',
    getFlag: (scope, key) => scope === MODULE_ID && key === 'bardicInspiration',
  });

  await triggerRollComplete(host, workflowFor({source, target}));

  assert.equal(target.created.length, 1);
  assert.equal(target.actor.effects.filter(effect =>
    effect.getFlag(MODULE_ID, 'bardicInspiration')
  ).length, 1);
  assert(!target.actor.effects.some(effect => effect.id === 'old-bardic'));
  assert.equal(target.actor.effects.length, 1);
  assert.equal(target.actor.effects[0].getFlag(MODULE_ID, 'bardicInspiration'), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {executeRawFull} from './full-host-fixture.mjs';

const MODULE_ID = 'arcane-dnd5e-2014-automation';
const source = await readFile(new URL('../src/automation.js', import.meta.url), 'utf8');

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function roster(members, {authoritative = true, stale = false} = {}) {
  return {members, authoritative, stale};
}

async function hostWith({users = [], roster: rosterSnapshot = undefined, currentMembers = undefined} = {}) {
  const host = await executeRawFull(source);
  host.game.users = users.map(user => ({...user}));
  host.game.user = {id: 'gm1', isGM: true, active: true};
  host.context.foundry.utils = {deepClone: clone, randomID: () => 'random'};
  if (currentMembers !== undefined) {
    host.context.__MT_PLAYERS__ = {currentMembers};
  } else if (rosterSnapshot !== undefined) {
    host.context.__MT_PLAYERS__ = {currentMembers: () => rosterSnapshot};
  }
  return host;
}

function player(id, active = true) {
  return {id, name: id, isGM: false, active};
}

function gm(id = 'gm1', active = true) {
  return {id, name: id, isGM: true, active};
}

function linkedActor({ownerId = null, ownership = null} = {}) {
  const flags = ownerId ? {mtcompat: {ownerId}} : {};
  return {
    uuid: 'Actor.caster',
    name: 'Caster',
    isToken: false,
    flags,
    ownership: ownership ?? (ownerId ? {default: 0, [ownerId]: 3} : {default: 0}),
  };
}

function syntheticActor({deltaOwnership, tokenFlag = null, actorFlag = null} = {}) {
  const token = {
    uuid: 'Scene.s1.Token.summon',
    actorLink: false,
    flags: tokenFlag ? {mtcompat: {ownerId: tokenFlag}} : {},
    _source: {},
  };
  if (deltaOwnership !== undefined) {
    token._source.delta = {ownership: deltaOwnership};
  }
  const actor = {
    uuid: 'Scene.s1.Token.summon.Actor.actor',
    name: 'Summon',
    isToken: true,
    token,
    baseActor: {uuid: 'Actor.summon'},
    flags: actorFlag ? {mtcompat: {ownerId: actorFlag}} : {},
    ownership: deltaOwnership ?? {default: 0},
  };
  return actor;
}

function summonToken(id) {
  const calls = {token: [], actor: []};
  const token = {
    uuid: `Scene.s1.Token.${id}`,
    update: async updates => {
      calls.token.push(clone(updates));
    },
    actor: {
      uuid: `Scene.s1.Token.${id}.Actor.actor`,
      isToken: true,
      update: async updates => {
        calls.actor.push(clone(updates));
      },
    },
  };
  return {token, calls};
}

function nativeSummonRecord(ownerUserId = null) {
  return {
    requestId: 'request-1',
    sourceActorUuid: 'Actor.caster',
    sourceTokenUuid: 'Scene.s1.Token.caster',
    sourceItemUuid: 'Actor.caster.Item.spell',
    activityId: 'activity-1',
    ownerUserId,
    sourceProvenance: null,
    inheritedRootEffectUuid: null,
    concentrationEffectUuid: null,
    contract: {
      marker: {
        artifactId: 'create-undead',
        choice: 'one-ghoul',
        profileId: 'ghoul',
        cleanup: 'retain-entity',
        control: {contractId: 'control-contract'},
      },
    },
  };
}

test('an offline owner of a normal character still receives the summon', async () => {
  const members = [gm(), player('player1', false), player('player2', false)];
  const host = await hostWith({users: members, roster: roster(members)});
  const resolved = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'}));
  assert.equal(resolved.status, 'assigned');
  assert.equal(resolved.ownerUserId, 'player1');
  assert.equal(resolved.source, 'actor-owner-flag');
  assert.deepEqual(clone(resolved.ownerUserIds), ['player1']);
});

test('a player who joins after boot resolves from the fresh REST roster', async () => {
  const host = await hostWith({
    users: [gm('gm1')],
    roster: roster([gm('gm1'), player('player1', false)]),
  });
  const resolved = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'}));
  assert.equal(resolved.status, 'assigned');
  assert.equal(resolved.ownerUserId, 'player1');
});

test('boot and identity user lists can never authorize without currentMembers', async () => {
  const host = await hostWith({
    users: [gm('gm1'), player('player1')],
  });
  host.context.__MT_BRIDGE_STATE__ = {
    identity: {users: [gm('gm1'), player('player1')]},
  };
  const missing = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'}));
  assert.equal(missing.ownerUserId, null);
  assert.equal(missing.status, 'campaign-members-unavailable');

  host.context.__MT_PLAYERS__ = {
    members: () => [gm('gm1'), player('player1')],
  };
  const legacyMembers = host.context.nativeSummonResolveOwner(
    linkedActor({ownerId: 'player1'}),
  );
  assert.equal(legacyMembers.ownerUserId, null);
  assert.equal(legacyMembers.status, 'campaign-members-unavailable');
});

test('a non-authoritative roster keeps DM control', async () => {
  const host = await hostWith({
    users: [gm('gm1'), player('player1')],
    roster: roster([gm('gm1'), player('player1')], {authoritative: false}),
  });
  const resolved = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'}));
  assert.equal(resolved.ownerUserId, null);
  assert.equal(resolved.status, 'campaign-members-unavailable');
});

test('a stale roster keeps DM control', async () => {
  const host = await hostWith({
    users: [gm('gm1'), player('player1')],
    roster: roster([gm('gm1'), player('player1')], {stale: true}),
  });
  const resolved = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'}));
  assert.equal(resolved.ownerUserId, null);
  assert.equal(resolved.status, 'campaign-members-unavailable');
});

test('a null, throwing or malformed roster keeps DM control', async () => {
  const host = await hostWith({
    users: [gm('gm1'), player('player1')],
    currentMembers: () => null,
  });
  assert.equal(
    host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'})).status,
    'campaign-members-unavailable',
  );

  host.context.__MT_PLAYERS__.currentMembers = () => {
    throw new Error('roster unavailable');
  };
  assert.equal(
    host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'})).status,
    'campaign-members-unavailable',
  );

  host.context.__MT_PLAYERS__.currentMembers = () => ({
    members: 'player1',
    authoritative: true,
    stale: false,
  });
  assert.equal(
    host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'})).status,
    'campaign-members-unavailable',
  );
});

test('a stale snapshot recovers only when a later call is fresh and authoritative', async () => {
  const host = await hostWith({
    users: [gm('gm1'), player('player1')],
    roster: roster([gm('gm1'), player('player1')], {stale: true}),
  });
  assert.equal(
    host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'})).status,
    'campaign-members-unavailable',
  );
  host.context.__MT_PLAYERS__.currentMembers = () => roster([gm('gm1'), player('player1')]);
  const fresh = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'}));
  assert.equal(fresh.status, 'assigned');
  assert.equal(fresh.ownerUserId, 'player1');
});

test('the authoritative roster wins over the boot snapshot and identity fallback', async () => {
  const host = await hostWith({
    users: [gm('gm1'), player('boot-player')],
    roster: roster([gm('gm1'), player('live-player')]),
  });
  host.context.__MT_BRIDGE_STATE__ = {
    identity: {users: [gm('gm1'), player('identity-player')]},
  };
  assert.equal(
    host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'live-player'})).ownerUserId,
    'live-player',
  );
  assert.equal(
    host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'boot-player'})).status,
    'owner-not-campaign-member',
  );
  assert.equal(
    host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'identity-player'})).status,
    'owner-not-campaign-member',
  );
});

test('the current actor ownerId wins over a drifted ownership mirror', async () => {
  const members = [gm(), player('player1'), player('player2')];
  const host = await hostWith({users: members, roster: roster(members)});
  const resolved = host.context.nativeSummonResolveOwner(
    linkedActor({ownerId: 'player1', ownership: {default: 0, player2: 3}}),
  );
  assert.equal(resolved.ownerUserId, 'player1');
  assert.equal(resolved.status, 'assigned');
});

test('transferring the character changes the next summon owner without a boot snapshot', async () => {
  const members = [gm(), player('player1'), player('player2')];
  const host = await hostWith({users: members, roster: roster(members)});
  const actor = linkedActor({ownerId: 'player1'});
  assert.equal(host.context.nativeSummonResolveOwner(actor).ownerUserId, 'player1');

  actor.flags.mtcompat.ownerId = 'player2';
  actor.ownership = {default: 0, player1: 0, player2: 3};
  const transferred = host.context.nativeSummonResolveOwner(actor);
  assert.equal(transferred.ownerUserId, 'player2');
  assert.equal(transferred.status, 'assigned');
});

test('multiple current owners keep DM control instead of choosing the first', async () => {
  const members = [gm(), player('player1'), player('player2')];
  const host = await hostWith({users: members, roster: roster(members)});
  const resolved = host.context.nativeSummonResolveOwner(
    linkedActor({ownership: {default: 0, player1: 3, player2: 3}}),
  );
  assert.equal(resolved.ownerUserId, null);
  assert.equal(resolved.status, 'multiple-current-owners');
  assert.deepEqual(clone(resolved.ownerUserIds), ['player1', 'player2']);
});

test('an owner outside the current campaign membership cannot receive the summon', async () => {
  const host = await hostWith({
    users: [gm('gm1'), player('player1')],
    roster: roster([gm('gm1'), player('player1')]),
  });
  const resolved = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'kicked-player'}));
  assert.equal(resolved.ownerUserId, null);
  assert.equal(resolved.status, 'owner-not-campaign-member');
});

test('a GM-only caster stays under DM control', async () => {
  const host = await hostWith({
    users: [gm('gm1'), player('player1')],
    roster: roster([gm('gm1'), player('player1')]),
  });
  const resolved = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'gm1'}));
  assert.equal(resolved.ownerUserId, null);
  assert.equal(resolved.status, 'owner-is-gm');
});

test('a synthetic summon resolves its owner from delta.ownership, not the base actor flag', async () => {
  const members = [gm(), player('player1'), player('player2')];
  const host = await hostWith({users: members, roster: roster(members)});
  const resolved = host.context.nativeSummonResolveOwner(syntheticActor({
    deltaOwnership: {default: 0, player1: 3},
    actorFlag: 'player2',
  }));
  assert.equal(resolved.ownerUserId, 'player1');
  assert.equal(resolved.source, 'delta-ownership');
});

test('a shared synthetic summon keeps DM control for the next auto summon', async () => {
  const members = [gm(), player('player1'), player('player2')];
  const host = await hostWith({users: members, roster: roster(members)});
  const resolved = host.context.nativeSummonResolveOwner(syntheticActor({
    deltaOwnership: {default: 0, player1: 3, player2: 3},
  }));
  assert.equal(resolved.ownerUserId, null);
  assert.equal(resolved.status, 'multiple-current-owners');
  assert.deepEqual(clone(resolved.ownerUserIds), ['player1', 'player2']);
});

test('an old token owner flag is only a fallback when delta ownership is absent', async () => {
  const members = [gm(), player('player1')];
  const host = await hostWith({users: members, roster: roster(members)});
  const fallback = host.context.nativeSummonResolveOwner(syntheticActor({
    tokenFlag: 'player1',
  }));
  assert.equal(fallback.ownerUserId, 'player1');
  assert.equal(fallback.source, 'token-flag');

  const deltaWins = host.context.nativeSummonResolveOwner(syntheticActor({
    deltaOwnership: {default: 0},
    tokenFlag: 'player1',
  }));
  assert.equal(deltaWins.ownerUserId, null);
  assert.equal(deltaWins.status, 'owner-missing');
  assert.equal(deltaWins.source, 'delta-ownership');
});

test('control release removes the synthetic caster owner without touching the entity', async () => {
  const members = [gm(), player('player1')];
  const host = await hostWith({users: members, roster: roster(members)});
  const tokenActor = syntheticActor({deltaOwnership: {default: 0, player1: 3}});
  tokenActor.effects = [{
    id: 'control-effect',
    disabled: false,
    flags: {
      [MODULE_ID]: {
        nativeSummonControl: {
          version: 1,
          contractId: 'control-contract',
          controllerActorUuid: 'Actor.caster',
          sourceItemUuid: 'Actor.caster.Item.spell',
          artifactId: 'create-undead',
          requestId: 'request-1',
          memberIndex: 0,
          tokenUuid: 'Scene.s1.Token.summon',
          lastInvocationId: 'request-1',
        },
      },
    },
  }];
  tokenActor.deleteEmbeddedDocuments = async () => {
    tokenActor.effects = [];
  };
  tokenActor.update = async updates => {
    Object.assign(tokenActor, updates);
    if (updates.ownership) {
      tokenActor.token._source.delta.ownership = clone(updates.ownership);
    }
  };
  const token = {
    uuid: 'Scene.s1.Token.summon',
    flags: {
      [MODULE_ID]: {
        nativeSummon: {
          requestId: 'request-1',
          lifecyclePolicy: 'retain-entity',
          controlContractId: 'control-contract',
          sourceActorUuid: 'Actor.caster',
          sourceTokenUuid: 'Scene.s1.Token.caster',
          sourceItemUuid: 'Actor.caster.Item.spell',
          artifactId: 'create-undead',
          tokenUuid: 'Scene.s1.Token.summon',
        },
      },
    },
    actor: tokenActor,
  };
  host.game.scenes = [{id: 's1', tokens: [token]}];
  await host.context.releaseNativeSummonControlCore({uuid: 'Actor.caster'});
  assert.deepEqual(clone(tokenActor.ownership), {default: 0, player1: 0});
  const resolved = host.context.nativeSummonResolveOwner(tokenActor);
  assert.equal(resolved.ownerUserId, null);
  assert.equal(resolved.status, 'owner-missing');
});

test('every token in a multi-token summon receives the same resolved owner', async () => {
  const members = [gm(), player('player1'), player('player2')];
  const host = await hostWith({users: members, roster: roster(members)});
  const owner = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'player1'}));
  assert.equal(owner.ownerUserId, 'player1');
  const record = nativeSummonRecord(owner.ownerUserId);
  const tokens = [summonToken('ghoul-1'), summonToken('ghoul-2'), summonToken('ghoul-3')];
  await host.context.nativeSummonApplyOwnershipAndProvenance(
    record,
    tokens.map(member => member.token),
  );
  for (const member of tokens) {
    assert.equal(member.calls.actor.length, 1);
    assert.deepEqual(member.calls.actor[0].ownership, {default: 0, player1: 3});
    assert.equal(member.calls.token.length, 1);
  }
});

test('a summon without a legal owner writes only default ownership', async () => {
  const members = [gm(), player('player1')];
  const host = await hostWith({users: members, roster: roster(members)});
  const owner = host.context.nativeSummonResolveOwner(linkedActor({ownerId: 'kicked-player'}));
  assert.equal(owner.ownerUserId, null);
  const record = nativeSummonRecord(owner.ownerUserId);
  const member = summonToken('ghoul-1');
  await host.context.nativeSummonApplyOwnershipAndProvenance(record, [member.token]);
  assert.deepEqual(member.calls.actor[0].ownership, {default: 0});
});

test('native summon use still rejects a non-GM browser session before resolution', async () => {
  const members = [gm(), player('player1')];
  const host = await hostWith({users: members, roster: roster(members)});
  host.game.user = {id: 'player1', isGM: false, active: true};
  const activity = {
    id: 'activity-1',
    type: 'summon',
    flags: {
      [MODULE_ID]: {
        nativeSummon: {
          provider: 'dnd5e',
          humanStep: 'native-summon-placement',
          artifactId: 'create-undead',
          choice: 'one-ghoul',
          profileId: 'ghoul',
          revision: 1,
          documentId: 'ghoul-document',
          expectedCount: 1,
          cleanup: 'dm-duration',
          uniqueness: null,
        },
      },
    },
    profiles: [{_id: 'profile-1', uuid: 'Compendium.test.Actor.ghoul-document', count: 1}],
    summon: {prompt: true},
  };
  await assert.rejects(
    async () => host.context.prepareNativeSummonUse(activity, {}),
    /native summon Activity use must execute in the GM browser session/,
  );
  assert.equal(host.warnings.length, 0);
});
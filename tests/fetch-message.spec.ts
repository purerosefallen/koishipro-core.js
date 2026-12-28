import { createOcgcoreWrapper, OcgcoreFatalError } from '../index';
import {
  OcgcoreScriptConstants as S,
  YGOProMessages,
  YGOProMsgHint,
  YGOProMsgNewTurn,
} from 'ygopro-msg-encode';

async function setup() {
  const wrapper = await createOcgcoreWrapper();
  wrapper.setScriptReader((path) => {
    if (path.endsWith('/utility.lua'))
      return 'Auxiliary = { PreloadUds = function() end }';
    if (path.endsWith('/c123.lua'))
      return 'function c123.initial_effect(c) Duel.Hint(1,0,42) end';
    if (path.endsWith('/first.lua')) return 'Duel.Hint(1,0,42)';
    if (path.endsWith('/second.lua')) return 'Duel.Hint(1,1,99)';
    return '';
  });
  return wrapper;
}

const first = [2, 1, 0, 42, 0, 0, 0];
const second = [2, 1, 1, 99, 0, 0, 0];

describe('OcgcoreDuel.fetchMessage', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('drains pending messages in order without advancing or replaying them', async () => {
    const wrapper = await setup();
    try {
      const duel = wrapper.createDuel(123);
      const core = wrapper.ocgcoreModule;
      const process = jest.spyOn(core, '_process');
      duel.preloadScript('./script/first.lua');
      duel.preloadScript('./script/second.lua');
      const batch = duel.fetchMessage();
      expect(batch).not.toHaveProperty('status');
      expect(batch.length).toBe(14);
      expect([...batch.raw]).toEqual([...first, ...second]);
      expect(batch.messages).toMatchObject([
        { type: 1, player: 0, desc: 42 },
        { type: 1, player: 1, desc: 99 },
      ]);
      expect(batch.message).toBeInstanceOf(YGOProMsgHint);
      expect(batch.message).toBe(batch.messages?.[1]);

      const read = jest.spyOn(core, '_get_message');
      expect(duel.fetchMessage()).toStrictEqual({
        length: 0,
        raw: new Uint8Array(0),
        message: undefined,
        messages: undefined,
      });
      expect(read).not.toHaveBeenCalled();
      duel.preloadScript('./script/second.lua');
      const single = duel.fetchMessage();
      expect(single.messages).toHaveLength(1);
      expect(single.message).toBe(single.messages?.[0]);
      expect([...single.raw]).toEqual(second);
      expect([...batch.raw]).toEqual([...first, ...second]);
      expect(process).not.toHaveBeenCalled();

      for (const player of [0, 1]) {
        duel.setPlayerInfo({ player, lp: 8000, startHand: 0, drawCount: 0 });
      }
      duel.startDuel(0);
      const turn = duel.process();
      expect(turn.message).toBeInstanceOf(YGOProMsgNewTurn);
      expect(turn.messages).toHaveLength(1);
    } finally {
      wrapper.finalize();
    }
  });

  test('newCard leaves initial_effect messages available to fetch', async () => {
    const wrapper = await setup();
    try {
      wrapper.setCardReader((code) => ({
        code,
        type: S.TYPE_MONSTER | S.TYPE_EFFECT,
      }));
      const duel = wrapper.createDuel(123);
      duel.newCard({
        code: 123,
        owner: 0,
        player: 0,
        location: S.LOCATION_DECK,
        sequence: 0,
        position: S.POS_FACEDOWN_DEFENSE,
      });
      expect([...duel.fetchMessage().raw]).toEqual(first);
    } finally {
      wrapper.finalize();
    }
  });

  test('process still consumes pending messages using only its own length', async () => {
    const wrapper = await setup();
    try {
      const duel = wrapper.createDuel(123);
      const length = jest.spyOn(wrapper.ocgcoreModule, '_get_message_length');
      duel.preloadScript('./script/first.lua');
      const batch = duel.process();
      expect(length).not.toHaveBeenCalled();
      expect(batch.status).toBe(2);
      expect([...batch.raw]).toEqual(first);
      expect(batch.message).toMatchObject({ desc: 42 });
      expect(duel.fetchMessage().length).toBe(0);
    } finally {
      wrapper.finalize();
    }
  });

  test('noParse skips decoding and decoder errors preserve the original bytes', async () => {
    const wrapper = await setup();
    try {
      const duel = wrapper.createDuel(123);
      const parse = jest.spyOn(YGOProMessages, 'getInstancesFromPayload');
      duel.preloadScript('./script/first.lua');
      const raw = duel.fetchMessage({ noParse: true });
      const unparsed: [undefined, undefined] = [raw.message, raw.messages];
      expect(unparsed).toEqual([undefined, undefined]);
      expect([...raw.raw]).toEqual(first);
      expect(parse).not.toHaveBeenCalled();
      parse.mockImplementationOnce(() => {
        throw new Error('Invalid payload');
      });
      duel.preloadScript('./script/first.lua');
      expect(duel.fetchMessage()).toStrictEqual(raw);
      expect(parse).toHaveBeenCalledTimes(1);
      expect(duel.ended).toBe(false);
    } finally {
      wrapper.finalize();
    }
  });

  test('a fatal length ends only the affected duel before throwing', async () => {
    const wrapper = await setup();
    try {
      const duel = wrapper.createDuel(123);
      const other = wrapper.createDuel(456);
      const core = wrapper.ocgcoreModule;
      const length = jest
        .spyOn(core, '_get_message_length')
        .mockReturnValueOnce(-1);
      const read = jest.spyOn(core, '_get_message');
      const process = jest.spyOn(core, '_process');
      const end = jest.spyOn(core, '_end_duel');
      const free = jest.spyOn(wrapper, 'free');
      const forget = jest.spyOn(wrapper, 'forgetDuel');
      const malloc = jest.spyOn(wrapper, 'malloc');
      const copy = jest.spyOn(wrapper, 'copyHeap');
      const parse = jest.spyOn(YGOProMessages, 'getInstancesFromPayload');

      expect(() => duel.fetchMessage()).toThrow(OcgcoreFatalError);
      expect(duel.ended).toBe(true);
      expect(end).toHaveBeenCalledWith(duel.duelPtr);
      expect(forget).toHaveBeenCalledWith(duel.duelPtr);
      expect(end.mock.invocationCallOrder[0]).toBeLessThan(
        free.mock.invocationCallOrder[0],
      );
      expect(free.mock.invocationCallOrder[1]).toBeLessThan(
        forget.mock.invocationCallOrder[0],
      );
      duel.endDuel();
      expect(end).toHaveBeenCalledTimes(1);
      expect(free).toHaveBeenCalledTimes(2);
      expect(forget).toHaveBeenCalledTimes(1);
      expect(() => duel.fetchMessage()).toThrow(/ended/);
      expect(() => duel.process()).toThrow(/ended/);
      expect(() => duel.preloadScript('./script/first.lua')).toThrow(/ended/);
      expect(() => duel.setResponse(new Uint8Array([1]))).toThrow(/ended/);
      expect(() => duel.queryFieldInfo()).toThrow(/ended/);
      expect(() => duel.snapshot()).toThrow(/ended/);
      expect(length).toHaveBeenCalledTimes(1);
      for (const op of [read, process, malloc, copy, parse]) {
        expect(op).not.toHaveBeenCalled();
      }

      other.preloadScript('./script/first.lua');
      expect(other.fetchMessage().message).toMatchObject({ desc: 42 });
    } finally {
      wrapper.finalize();
    }
  });
});

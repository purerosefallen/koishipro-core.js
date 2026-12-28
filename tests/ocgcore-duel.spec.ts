import { OcgcoreDuel } from '../src/ocgcore-duel';
import { QUERY_BUFFER_SIZE, RETURN_BUFFER_SIZE } from '../src/constants';
import {
  createOcgcoreDuelFromSnapshot,
  createOcgcoreWrapper,
} from '../src/create-ocgcore-wrapper';
import {
  decodeOcgcoreDuelSnapshot,
  encodeOcgcoreDuelSnapshot,
} from '../src/ocgcore-snapshot';
import { YGOProMsgNewTurn, YGOProMsgSelectYesNo } from 'ygopro-msg-encode';

const INITIAL_RECEIVE_CAPACITY = 256 * 1024;
const FULL_HINT_COUNT = 255;
const BOUNDARY_TAIL = 'y'.repeat(252) + 'end';
const OVERSIZED_TAIL = BOUNDARY_TAIL + 'z';

function encodeHint(text: string): Buffer {
  const bytes = Buffer.from(text, 'ascii');
  const payload = Buffer.alloc(bytes.length + 4);
  payload[0] = 164; // MSG_SHOW_HINT
  payload.writeUInt16LE(bytes.length, 1);
  bytes.copy(payload, 3);
  return payload;
}

function preloadHints(duel: OcgcoreDuel, count: number, tail: string): Buffer {
  const file = `receive-buffer-${count}-${tail.length}.lua`;
  duel.ocgcoreWrapper.setScriptReader(
    (path) =>
      path.endsWith(`/${file}`)
        ? `
          local hint = string.rep('x', 1023)
          for i = 1, ${count} do Debug.ShowHint(hint) end
          Debug.ShowHint(${JSON.stringify(tail)})
        `
        : '',
    true,
  );
  duel.preloadScript(`./script/${file}`);
  const fullHint = encodeHint('x'.repeat(1023));
  return Buffer.concat([
    ...Array<Buffer>(count).fill(fullHint),
    encodeHint(tail),
  ]);
}

function expectProcessPayload(duel: OcgcoreDuel, expected: Buffer): void {
  const { length, raw, status } = duel.process({ noParse: true });
  expect(status).toBe(2);
  expect(length).toBe(expected.length);
  expect(Buffer.from(raw).equals(expected)).toBe(true);
}

const concatRaw = (...chunks: Uint8Array[]): Uint8Array => {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const raw = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    raw.set(chunk, offset);
    offset += chunk.length;
  }
  return raw;
};

describe('OcgcoreDuel.advance', () => {
  test('splits multi-message payloads and handles response messages by type', () => {
    const duel = new OcgcoreDuel(
      {
        malloc: jest.fn(() => 100),
        free: jest.fn(),
        forgetDuel: jest.fn(),
        ocgcoreModule: {
          _end_duel: jest.fn(),
        },
      } as any,
      1,
    );
    const responseMessage = new YGOProMsgSelectYesNo();
    const trailingMessage = new YGOProMsgNewTurn();

    const responseRaw = responseMessage.toPayload();
    const trailingRaw = trailingMessage.toPayload();
    const mergedRaw = concatRaw(responseRaw, trailingRaw);

    const process = jest
      .fn()
      .mockReturnValueOnce({
        length: mergedRaw.length,
        raw: mergedRaw,
        status: 1,
        messages: [responseMessage, trailingMessage],
        message: trailingMessage,
      })
      .mockReturnValueOnce({
        length: 0,
        raw: new Uint8Array(0),
        status: 2,
      });
    (duel as any).process = process;

    const setResponse = jest
      .spyOn(duel, 'setResponse')
      .mockImplementation(() => undefined);
    const advancor = jest.fn(() => new Uint8Array([1]));

    const results = Array.from(duel.advance(advancor));

    expect(results).toHaveLength(3);
    expect(results[0].status).toBe(0);
    expect(results[0].raw).toEqual(responseRaw);
    expect(results[0].message).toBe(responseMessage);
    expect(results[0].messages).toEqual([responseMessage]);

    expect(results[1].status).toBe(1);
    expect(results[1].raw).toEqual(trailingRaw);
    expect(results[1].message).toBe(trailingMessage);
    expect(results[1].messages).toEqual([trailingMessage]);

    expect(advancor).toHaveBeenCalledTimes(1);
    expect(advancor).toHaveBeenCalledWith(responseMessage);
    expect(setResponse).toHaveBeenCalledTimes(1);
    expect(setResponse).toHaveBeenCalledWith(new Uint8Array([1]));
  });
});

describe('OcgcoreDuel buffers', () => {
  test('reuses constructor-allocated receivePtr for query and receive paths', () => {
    const malloc = jest.fn().mockReturnValueOnce(200).mockReturnValueOnce(400);
    const free = jest.fn();
    const copyHeap = jest.fn(
      (_ptr: number, length: number) => new Uint8Array(length),
    );
    const setHeap = jest.fn();
    const forgetDuel = jest.fn();
    const ocgcoreModule = {
      _end_duel: jest.fn(),
      _start_duel: jest.fn(),
      _process: jest.fn(() => 0),
      _get_message: jest.fn(),
      _query_field_info: jest.fn(() => 0),
      _get_registry_keys: jest.fn(() => 0),
      _set_responseb: jest.fn(),
    };
    const duel = new OcgcoreDuel(
      {
        malloc,
        free,
        copyHeap,
        setHeap,
        forgetDuel,
        ocgcoreModule,
      } as any,
      1,
    );

    duel.process({ noParse: true });
    duel.queryFieldInfo({ noParse: true });
    duel.getRegistryKeys();
    duel.startDuel(0);
    duel.setResponse(new Uint8Array([1, 2, 3]));
    duel.endDuel();

    expect(malloc).toHaveBeenNthCalledWith(1, RETURN_BUFFER_SIZE);
    expect(malloc).toHaveBeenNthCalledWith(2, QUERY_BUFFER_SIZE);
    expect(ocgcoreModule._get_message).toHaveBeenCalledWith(1, 400);
    expect(ocgcoreModule._query_field_info).toHaveBeenCalledWith(1, 400);
    expect(ocgcoreModule._get_registry_keys).toHaveBeenCalledWith(1, 400);
    expect(setHeap).toHaveBeenNthCalledWith(
      1,
      200,
      new Uint8Array(RETURN_BUFFER_SIZE),
    );
    expect(setHeap).toHaveBeenNthCalledWith(2, 200, new Uint8Array([1, 2, 3]));
    expect(ocgcoreModule._set_responseb).toHaveBeenCalledWith(1, 200);
    expect(free).toHaveBeenCalledWith(400);
    expect(free).toHaveBeenCalledWith(200);
    expect(free).toHaveBeenCalledTimes(2);
    expect(malloc).toHaveBeenCalledTimes(2);
    expect(forgetDuel).toHaveBeenCalledWith(1);
  });

  test('grows the real WASM receive buffer only when the next payload exceeds capacity', async () => {
    const wrapper = await createOcgcoreWrapper();
    const core = wrapper.ocgcoreModule;
    try {
      // Emscripten replaces these exports on their first call.
      core._free(core._malloc(1));
      const malloc = jest.spyOn(core, '_malloc');
      const free = jest.spyOn(core, '_free');
      const duel = wrapper.createDuel(123);
      expect(malloc).toHaveBeenNthCalledWith(2, INITIAL_RECEIVE_CAPACITY);
      const initialPtr = malloc.mock.results[1].value;
      duel.process({ noParse: true });
      const readMessage = core._get_message.bind(core);
      const getMessage = jest.spyOn(core, '_get_message');

      const boundary = preloadHints(duel, FULL_HINT_COUNT, BOUNDARY_TAIL);
      expect(boundary.length).toBe(INITIAL_RECEIVE_CAPACITY);
      malloc.mockClear();
      free.mockClear();
      expectProcessPayload(duel, boundary);
      expect(malloc).not.toHaveBeenCalled();
      expect(free).not.toHaveBeenCalled();
      expect(getMessage).toHaveBeenLastCalledWith(duel.duelPtr, initialPtr);

      const oversized = preloadHints(duel, FULL_HINT_COUNT, OVERSIZED_TAIL);
      expect(oversized.length).toBe(INITIAL_RECEIVE_CAPACITY + 1);
      malloc.mockClear();
      free.mockClear();
      getMessage.mockImplementationOnce((duelPtr, ptr) => {
        expect(malloc.mock.calls).toEqual([[oversized.length]]);
        expect(free.mock.calls).toEqual([[initialPtr]]);
        expect(free.mock.invocationCallOrder[0]).toBeLessThan(
          malloc.mock.invocationCallOrder[0],
        );
        expect(ptr).toBe(malloc.mock.results[0].value);
        return readMessage(duelPtr, ptr);
      });
      expectProcessPayload(duel, oversized);
      const grownPtr = malloc.mock.results[0].value;

      const small = preloadHints(duel, 0, 'small');
      malloc.mockClear();
      free.mockClear();
      expectProcessPayload(duel, small);
      expect(getMessage).toHaveBeenLastCalledWith(duel.duelPtr, grownPtr);

      const queryFieldInfo = jest.spyOn(core, '_query_field_info');
      const getRegistryKeys = jest.spyOn(core, '_get_registry_keys');
      duel.queryFieldInfo({ noParse: true });
      duel.getRegistryKeys();
      expect(queryFieldInfo).toHaveBeenCalledWith(duel.duelPtr, grownPtr);
      expect(getRegistryKeys).toHaveBeenCalledWith(duel.duelPtr, grownPtr);
      expect(malloc).not.toHaveBeenCalled();
      expect(free).not.toHaveBeenCalled();

      duel.endDuel();
      duel.endDuel();
      expect(free.mock.calls.filter(([ptr]) => ptr === grownPtr)).toEqual([
        [grownPtr],
      ]);
    } finally {
      wrapper.finalize();
    }
  });

  test.each([
    {
      kind: 'expanded',
      tail: OVERSIZED_TAIL,
      savedCapacity: INITIAL_RECEIVE_CAPACITY + 1,
    },
    { kind: 'legacy', tail: BOUNDARY_TAIL, savedCapacity: undefined },
  ])(
    'restores the receive capacity from a $kind snapshot',
    async ({ tail, savedCapacity }) => {
      const wrapper = await createOcgcoreWrapper();
      const duel = wrapper.createDuel(123);
      let snapshot: Uint8Array;
      let expected: Buffer;
      try {
        if (savedCapacity !== undefined) {
          const oversized = preloadHints(duel, FULL_HINT_COUNT, OVERSIZED_TAIL);
          const core = wrapper.ocgcoreModule;
          const readMessage = core._get_message.bind(core);
          const malloc = jest.spyOn(core, '_malloc');
          jest
            .spyOn(core, '_get_message')
            .mockImplementationOnce((duelPtr, ptr) => {
              expect(malloc.mock.calls).toEqual([[oversized.length]]);
              expect(ptr).toBe(malloc.mock.results[0].value);
              return readMessage(duelPtr, ptr);
            });
          expectProcessPayload(duel, oversized);
        }
        expected = preloadHints(duel, FULL_HINT_COUNT, tail);
        snapshot = duel.snapshot();
        const { metadata, memory } = decodeOcgcoreDuelSnapshot(snapshot);
        expect(metadata.duel.receiveCapacity).toBe(
          savedCapacity ?? INITIAL_RECEIVE_CAPACITY,
        );
        if (savedCapacity === undefined) {
          delete metadata.duel.receiveCapacity;
          snapshot = encodeOcgcoreDuelSnapshot(metadata, memory);
        }
      } finally {
        wrapper.finalize();
      }

      const restored = await createOcgcoreDuelFromSnapshot(snapshot);
      const restoredWrapper = restored.ocgcoreWrapper;
      const malloc = jest.spyOn(restoredWrapper.ocgcoreModule, '_malloc');
      const free = jest.spyOn(restoredWrapper.ocgcoreModule, '_free');
      try {
        expectProcessPayload(restored, expected);
        expect(malloc).not.toHaveBeenCalled();
        expect(free).not.toHaveBeenCalled();
      } finally {
        restoredWrapper.finalize();
      }
    },
  );

  test('fetchMessage reuses the receive buffer at capacity and grows it only once above capacity', async () => {
    const wrapper = await createOcgcoreWrapper();
    try {
      const duel = wrapper.createDuel(123);
      const malloc = jest.spyOn(wrapper, 'malloc');
      const free = jest.spyOn(wrapper, 'free');
      for (const [i, tail] of [
        BOUNDARY_TAIL,
        OVERSIZED_TAIL,
        BOUNDARY_TAIL,
      ].entries()) {
        const expected = preloadHints(duel, FULL_HINT_COUNT, tail);
        const { length, raw } = duel.fetchMessage({ noParse: true });
        expect(length).toBe(expected.length);
        expect(Buffer.from(raw).equals(expected)).toBe(true);
        expect(malloc).toHaveBeenCalledTimes(i === 0 ? 0 : 1);
        expect(free).toHaveBeenCalledTimes(i === 0 ? 0 : 1);
      }
      expect(malloc.mock.calls).toEqual([[INITIAL_RECEIVE_CAPACITY + 1]]);
      expect(free).toHaveBeenCalledTimes(1);
      expect(duel.fetchMessage().length).toBe(0);
    } finally {
      wrapper.finalize();
    }
  });

  test.each(['process', 'fetchMessage'] as const)(
    '%s throws on allocation failure before copying and only frees live pointers',
    (method) => {
      const malloc = jest
        .fn()
        .mockReturnValueOnce(200)
        .mockReturnValueOnce(400)
        .mockReturnValueOnce(0);
      const free = jest.fn();
      const copyHeap = jest.fn();
      const _get_message = jest.fn();
      const duel = new OcgcoreDuel(
        {
          malloc,
          free,
          copyHeap,
          forgetDuel: jest.fn(),
          ocgcoreModule: {
            _process: () => INITIAL_RECEIVE_CAPACITY + 1,
            _get_message_length: () => INITIAL_RECEIVE_CAPACITY + 1,
            _get_message,
            _end_duel: jest.fn(),
          },
        } as any,
        1,
      );

      expect(() => duel[method]({ noParse: true })).toThrow(
        'Unable to allocate a 262145-byte ocgcore receive buffer',
      );
      expect(duel.ended).toBe(false);
      expect(malloc).toHaveBeenLastCalledWith(INITIAL_RECEIVE_CAPACITY + 1);
      expect(free.mock.calls).toEqual([[400]]);
      expect(_get_message).not.toHaveBeenCalled();
      expect(copyHeap).not.toHaveBeenCalled();

      duel.endDuel();
      duel.endDuel();
      expect(free.mock.calls).toEqual([[400], [200]]);
    },
  );
});

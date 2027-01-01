import {
  arr,
  bool,
  int,
  method,
  union,
  obj,
  oneOf,
  Server,
  Session,
  SessionId,
  str,
} from "@earendil-works/pi-roam/v1";
import { imessagePlugin as imessage } from "./plugin.ts";

import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
export const switches = ["send_file"] as const;
const spec = toolSwitches(switches, "iMessage attachments");
export const FileTools = imessage.thing("tools", {
  ...spec,
  seed: { ...spec.seed, input: { disabled: ["send_file"] } },
});

export const Relay = imessage.remote("relay", {
  version: 1,
  params: { session: SessionId },
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    ended: method(obj({ entry: str(), text: str(), run: str() })),
    discard: method(obj({ run: str() })),
    stage: method(
      obj({ name: str({ min: 1, max: 255 }), run: str() }),
      obj({ ok: bool(), detail: str() }),
    ),
  },
});

const compaction = obj({ task: int({ min: 1 }) });
export const Control = imessage.remote("control", {
  version: 2,
  params: { session: SessionId },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  methods: {
    images: method(
      obj({
        text: str(),
        sender: str(),
        requestId: str(),
        images: arr(obj({ mimeType: str(), data: str() })),
      }),
    ),
    command: method(
      obj({ action: oneOf("status", "stop", "new", "compact") }),
      union([obj({ text: str() }), compaction]),
    ),
    waitForCompaction: method(compaction, obj({ text: str() })),
  },
});

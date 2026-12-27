import type { Migration } from "../migrate";
import { migration as m0001 } from "./0001_init";
import { migration as m0002 } from "./0002_inbox";
import { migration as m0003 } from "./0003_outbox";
import { migration as m0004 } from "./0004_runlog";
import { migration as m0005 } from "./0005_calendar";
import { migration as m0006 } from "./0006_approval";
import { migration as m0007 } from "./0007_judgments";
import { migration as m0008 } from "./0008_memory";
import { migration as m0009 } from "./0009_inbox_defer";
import { migration as m0010 } from "./0010_prune_indexes";
import { migration as m0011 } from "./0011_judgments_prune_index";
import { migration as m0012 } from "./0012_inbox_defer_tries";

/** 番号順。追加するときは、ファイルを 1 つ作り、ここに 1 行足す。 */
export const migrations: readonly Migration[] = [
  m0001,
  m0002,
  m0003,
  m0004,
  m0005,
  m0006,
  m0007,
  m0008,
  m0009,
  m0010,
  m0011,
  m0012,
];

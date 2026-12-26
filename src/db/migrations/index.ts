import type { Migration } from "../migrate";
import { migration as m0001 } from "./0001_init";
import { migration as m0002 } from "./0002_inbox";

/** 番号順。追加するときは、ファイルを 1 つ作り、ここに 1 行足す。 */
export const migrations: readonly Migration[] = [m0001, m0002];

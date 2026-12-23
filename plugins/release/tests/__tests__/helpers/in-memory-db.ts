import type { BaseDocument, DocumentFilter, DocumentUpdate, IDocumentDatabase } from '@kb-labs/sdk';

function matchesFilter<T extends BaseDocument>(doc: T, filter: DocumentFilter<T>): boolean {
  for (const [key, cond] of Object.entries(filter as Record<string, unknown>)) {
    const val = (doc as Record<string, unknown>)[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      const ops = cond as Record<string, unknown>;
      if ('$eq' in ops && val !== ops['$eq']) { return false; }
      if ('$ne' in ops && val === ops['$ne']) { return false; }
      if ('$gte' in ops && String(val ?? '') < String(ops['$gte'])) { return false; }
      if ('$lte' in ops && String(val ?? '') > String(ops['$lte'])) { return false; }
      if ('$lt' in ops && String(val ?? '') >= String(ops['$lt'])) { return false; }
      if ('$gt' in ops && String(val ?? '') <= String(ops['$gt'])) { return false; }
      if ('$in' in ops && Array.isArray(ops['$in']) && !ops['$in'].includes(val)) { return false; }
    } else if (val !== cond) {
      return false;
    }
  }
  return true;
}

export function createInMemoryReleaseDb(): IDocumentDatabase {
  const store = new Map<string, BaseDocument[]>();
  let seq = 0;

  const getCol = (name: string): BaseDocument[] => {
    let col = store.get(name);
    if (!col) {
      col = [];
      store.set(name, col);
    }
    return col;
  };

  const db = {
    async ensureCollection(name: string): Promise<void> {
      getCol(name);
    },
    async find<T extends BaseDocument>(
      collection: string,
      filter: DocumentFilter<T>,
      options?: { sort?: Record<string, 1 | -1>; limit?: number },
    ): Promise<T[]> {
      let rows = (getCol(collection) as T[]).filter((d) => matchesFilter(d, filter));
      if (options?.sort) {
        const entries = Object.entries(options.sort);
        rows = [...rows].sort((a, b) => {
          for (const [k, dir] of entries) {
            const av = (a as Record<string, unknown>)[k];
            const bv = (b as Record<string, unknown>)[k];
            if (av === bv) { continue; }
            return (String(av ?? '') < String(bv ?? '') ? -1 : 1) * dir;
          }
          return 0;
        });
      }
      if (options?.limit !== undefined) {
        rows = rows.slice(0, options.limit);
      }
      return rows.map((r) => ({ ...r }));
    },
    async findById<T extends BaseDocument>(collection: string, id: string): Promise<T | null> {
      const found = (getCol(collection) as T[]).find((d) => d.id === id);
      return found ? { ...found } : null;
    },
    async count<T extends BaseDocument>(collection: string, filter: DocumentFilter<T>): Promise<number> {
      return (getCol(collection) as T[]).filter((d) => matchesFilter(d, filter)).length;
    },
    async insertOne<T extends BaseDocument>(
      collection: string,
      doc: Omit<T, 'id' | 'createdAt' | 'updatedAt'>,
    ): Promise<T> {
      const now = Date.now();
      const created: T = {
        ...doc,
        id: `doc_${++seq}`,
        createdAt: now,
        updatedAt: now,
      } as T;
      getCol(collection).push(created);
      return { ...created };
    },
    async insertMany<T extends BaseDocument>(
      collection: string,
      docs: Array<Omit<T, 'id' | 'createdAt' | 'updatedAt'>>,
    ): Promise<T[]> {
      const out: T[] = [];
      for (const doc of docs) {
        out.push(await db.insertOne<T>(collection, doc));
      }
      return out;
    },
    async updateById<T extends BaseDocument>(
      collection: string,
      id: string,
      update: DocumentUpdate<T>,
    ): Promise<T | null> {
      const col = getCol(collection) as T[];
      const idx = col.findIndex((d) => d.id === id);
      if (idx === -1) { return null; }
      const set = update.$set ?? {};
      const next: T = { ...col[idx]!, ...set, updatedAt: Date.now() };
      col[idx] = next;
      return { ...next };
    },
    async updateOne<T extends BaseDocument>(
      collection: string,
      filter: DocumentFilter<T>,
      update: DocumentUpdate<T>,
      options?: { upsert?: boolean },
    ): Promise<T | null> {
      const col = getCol(collection) as T[];
      const idx = col.findIndex((d) => matchesFilter(d, filter));
      const set = update.$set ?? {};
      if (idx === -1) {
        if (options?.upsert) {
          return db.insertOne<T>(collection, set as Omit<T, 'id' | 'createdAt' | 'updatedAt'>);
        }
        return null;
      }
      const next: T = { ...col[idx]!, ...set, updatedAt: Date.now() };
      col[idx] = next;
      return { ...next };
    },
    async updateMany<T extends BaseDocument>(
      collection: string,
      filter: DocumentFilter<T>,
      update: DocumentUpdate<T>,
    ): Promise<number> {
      const col = getCol(collection) as T[];
      const set = update.$set ?? {};
      let count = 0;
      for (let i = 0; i < col.length; i++) {
        if (matchesFilter(col[i]!, filter)) {
          col[i] = { ...col[i]!, ...set, updatedAt: Date.now() };
          count++;
        }
      }
      return count;
    },
    async deleteById(collection: string, id: string): Promise<boolean> {
      const col = getCol(collection);
      const idx = col.findIndex((d) => d.id === id);
      if (idx === -1) { return false; }
      col.splice(idx, 1);
      return true;
    },
    async deleteOne<T extends BaseDocument>(collection: string, filter: DocumentFilter<T>): Promise<boolean> {
      const col = getCol(collection) as T[];
      const idx = col.findIndex((d) => matchesFilter(d, filter));
      if (idx === -1) { return false; }
      col.splice(idx, 1);
      return true;
    },
    async deleteMany<T extends BaseDocument>(collection: string, filter: DocumentFilter<T>): Promise<number> {
      const col = getCol(collection) as T[];
      const before = col.length;
      store.set(collection, col.filter((d) => !matchesFilter(d, filter)));
      return before - getCol(collection).length;
    },
    async findOne<T extends BaseDocument>(collection: string, filter: DocumentFilter<T>): Promise<T | null> {
      const found = (getCol(collection) as T[]).find((d) => matchesFilter(d, filter));
      return found ? { ...found } : null;
    },
  };

  return db as unknown as IDocumentDatabase;
}

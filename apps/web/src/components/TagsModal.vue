<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import type { TagGroup, TagProposal } from '@zollify/shared';
import { knownTags, proposeTags, taggedCount } from '@zollify/shared';
import { Icon, ModalShell, ZButton, errorText, typeColor } from '@zollify/ui';
import { allDiscounts, allProducts, applyTagProposals, renameTags, saveTagGroups, tagGroups } from '@zollify/platform';

/**
 * The account's tags: which there are, what they are recognised by, and - on
 * saving - which items in the catalogue would get one by their name.
 *
 * Nothing is tagged without being shown first. A name is only a hint: what
 * counts at the till is the tag on the item, and that is put there here, by
 * a person who saw the list.
 */
const emit = defineEmits<{ close: [] }>();

interface TagRow {
  /** The name it was saved under, so a rename can follow it into the catalogue; null for a new tag. */
  was: string | null;
  name: string;
  keywords: string;
}
interface GroupRow {
  id: string;
  name: string;
  productTypes: string[];
  tags: TagRow[];
}

const form = reactive<{ groups: GroupRow[] }>({
  groups: tagGroups.value.map((g) => ({
    id: g.id,
    name: g.name,
    productTypes: [...(g.productTypes ?? [])],
    tags: g.tags.map((t) => ({ was: t.name, name: t.name, keywords: (t.keywords ?? []).join(', ') })),
  })),
});
const error = ref<string | null>(null);
const types = computed(() => [...new Set(allProducts.value.map((p) => p.type).filter((t): t is string => !!t))].sort());
/** Tags on items or rules that no group lists - they work, they are only not recognised by name. */
const loose = computed(() => {
  const listed = new Set(form.groups.flatMap((g) => g.tags.flatMap((t) => [t.was, t.name.trim()])));
  return knownTags([], allProducts.value, allDiscounts.value).filter((t) => !listed.has(t));
});

function addGroup(): void {
  form.groups.push({ id: crypto.randomUUID(), name: '', productTypes: [], tags: [{ was: null, name: '', keywords: '' }] });
}
const used = (row: TagRow): number => (row.was ? taggedCount(allProducts.value, row.was) : 0);

// ── Step two: what the names in the catalogue would be tagged ───────────────
const step = ref<'edit' | 'apply'>('edit');
const proposals = ref<TagProposal[]>([]);
const picked = ref(new Set<string>());
const keyOf = (p: TagProposal): string => `${p.productId}:${p.variantId ?? ''}`;
function toggle(p: TagProposal): void {
  const next = new Set(picked.value);
  if (!next.delete(keyOf(p))) next.add(keyOf(p));
  picked.value = next;
}

function built(): TagGroup[] | string {
  const groups: TagGroup[] = [];
  const seen = new Map<string, string>();
  for (const g of form.groups) {
    const tags = g.tags
      .filter((t) => t.name.trim())
      .map((t) => {
        const keywords = [...new Set(t.keywords.split(',').map((k) => k.trim()).filter(Boolean))];
        return { name: t.name.trim(), ...(keywords.length ? { keywords } : {}) };
      });
    if (!tags.length && !g.name.trim()) continue;
    if (!g.name.trim()) return 'Give each group a name - "Print size", say.';
    for (const t of tags) {
      const other = seen.get(t.name.toLowerCase());
      if (other) return `"${t.name}" is listed twice${other === g.name.trim() ? '' : ` (in ${other} and ${g.name.trim()})`}. A tag is one thing, so it can only be listed once.`;
      seen.set(t.name.toLowerCase(), g.name.trim());
    }
    groups.push({ id: g.id, name: g.name.trim(), ...(g.productTypes.length ? { productTypes: [...g.productTypes] } : {}), tags });
  }
  return groups;
}

async function save(): Promise<void> {
  const groups = built();
  if (typeof groups === 'string') {
    error.value = groups;
    return;
  }
  error.value = null;
  try {
    // A renamed tag is renamed on every item and rule that carries it, or they would be left with a tag nothing lists.
    const renames = new Map<string, string>();
    for (const g of form.groups) for (const t of g.tags) if (t.was && t.name.trim() && t.name.trim() !== t.was) renames.set(t.was, t.name.trim());
    await renameTags(renames);
    await saveTagGroups(groups);
    proposals.value = proposeTags(groups, allProducts.value);
    if (!proposals.value.length) return emit('close');
    picked.value = new Set(proposals.value.map(keyOf));
    step.value = 'apply';
  } catch (err) {
    error.value = errorText(err, 'Could not save the tags.');
  }
}

async function apply(): Promise<void> {
  error.value = null;
  try {
    await applyTagProposals(proposals.value.filter((p) => picked.value.has(keyOf(p))));
    emit('close');
  } catch (err) {
    error.value = errorText(err, 'Could not tag those items.');
  }
}
</script>

<template>
  <ModalShell :title="step === 'edit' ? 'Tags' : 'Tag these items?'" wide @close="emit('close')">
    <div v-if="step === 'edit'" class="form">
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p class="hint">A tag says what kind of item something is across products - every A3 print, whatever it is a print of. A discount on a tag covers each item that carries it, so a new product joins the deal the moment it is tagged.</p>

      <fieldset v-for="(g, gi) in form.groups" :key="g.id" class="group">
        <legend>
          <input v-model="g.name" type="text" placeholder="Group name (Print size)" aria-label="Group name" />
          <button type="button" class="quiet" :aria-label="`Remove group ${g.name || gi + 1}`" @click="form.groups.splice(gi, 1)"><Icon name="x" :size="14" /></button>
        </legend>
        <div v-if="types.length" class="types">
          <span class="lbl">Recognise names in</span>
          <label v-for="t in types" :key="t" class="inline">
            <input v-model="g.productTypes" type="checkbox" :value="t" />
            <span :style="{ color: typeColor(t) }">{{ t }}</span>
          </label>
          <small>{{ g.productTypes.length ? '' : 'None ticked: every type.' }}</small>
        </div>
        <div v-for="(t, ti) in g.tags" :key="ti" class="tag">
          <input v-model="t.name" type="text" placeholder="Tag (A3)" aria-label="Tag name" />
          <input v-model="t.keywords" type="text" placeholder="Also called (20x45cm, 50x30cm)" aria-label="Also called" />
          <small>{{ used(t) ? `${used(t)} item${used(t) === 1 ? '' : 's'}` : '' }}</small>
          <button type="button" class="quiet" :aria-label="`Remove tag ${t.name || ti + 1}`" @click="g.tags.splice(ti, 1)"><Icon name="x" :size="14" /></button>
        </div>
        <button type="button" class="quiet add" @click="g.tags.push({ was: null, name: '', keywords: '' })">+ Add tag</button>
      </fieldset>
      <button type="button" class="quiet add" @click="addGroup">+ Add group</button>

      <p class="hint">A variant is recognised when its whole name is the tag or one of its other names - "50x50 framed" is not "50x50". Capitals and spaces do not matter. A product is recognised when its title contains one ("Deskmat - Sky" is a Deskmat).</p>
      <p class="hint">Taking a tag off this list leaves it on the items that carry it, and discounts on it keep working.<template v-if="loose.length"> In use but not listed here: {{ loose.join(', ') }}.</template></p>
    </div>

    <div v-else class="form">
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p class="hint">Going by their names, these would be tagged. Untick any that should not be - nothing else in the catalogue changes, and no tag is ever taken off.</p>
      <ul class="proposals">
        <li v-for="p in proposals" :key="keyOf(p)">
          <label class="inline">
            <input type="checkbox" :checked="picked.has(keyOf(p))" @change="toggle(p)" />
            <span class="name">{{ p.label }}</span>
            <span v-for="t in p.add" :key="t" class="chip">{{ t }}</span>
          </label>
        </li>
      </ul>
    </div>

    <template #footer>
      <div v-if="step === 'edit'" class="actions">
        <span class="spacer"></span>
        <button type="button" @click="emit('close')">Cancel</button>
        <ZButton variant="primary" :action="save">Save</ZButton>
      </div>
      <div v-else class="actions">
        <span class="spacer"></span>
        <button type="button" @click="emit('close')">Not now</button>
        <ZButton variant="primary" :action="apply" :disabled="!picked.size">Tag {{ picked.size }} item{{ picked.size === 1 ? '' : 's' }}</ZButton>
      </div>
    </template>
  </ModalShell>
</template>

<style scoped>
.form { display: flex; flex-direction: column; gap: .7rem; }
label.inline { display: flex; flex-direction: row; align-items: center; gap: .4rem; font-size: .84rem; }
.group { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .6rem .8rem; display: flex; flex-direction: column; gap: .45rem; background: var(--zfy-bg, #f1f4f6); min-width: 0; }
.group legend { display: flex; align-items: center; gap: .3rem; padding: 0 .3rem; }
.group legend input { font-weight: 600; min-width: 0; width: 16rem; max-width: 60vw; }
.types { display: flex; flex-wrap: wrap; align-items: center; gap: .2rem .8rem; font-size: .84rem; }
.types .lbl, .types small, .tag small { color: var(--zfy-muted, #5a6472); font-size: .76rem; }
.tag { display: grid; grid-template-columns: minmax(6rem, 10rem) 1fr 4.5rem auto; gap: .4rem; align-items: center; }
.tag input { min-width: 0; }
.tag button, .group legend button { min-height: 2.2rem; min-width: 2.2rem; padding: .2rem; color: var(--zfy-muted, #5a6472); }
.add { align-self: flex-start; color: var(--zfy-accent-ink, #0a5a4a); font-size: .8rem; }
.proposals { list-style: none; margin: 0; padding: 0; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; max-height: 50vh; overflow-y: auto; }
.proposals li { padding: .35rem .7rem; }
.proposals li + li { border-top: 1px solid var(--zfy-line, #d6dde4); }
.proposals .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chip { padding: .1rem .5rem; border-radius: 999px; background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); font-size: .76rem; font-weight: 600; }
.actions { display: flex; gap: .5rem; align-items: center; }
.spacer { flex: 1; }
@media (max-width: 640px) {
  .tag { grid-template-columns: 1fr auto; }
  .tag small { display: none; }
  .tag input:nth-of-type(2) { grid-column: 1; grid-row: 2; }
}
</style>

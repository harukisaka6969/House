-- 人間関係ネットワーク: 表示名の変更関数。
--   network_rename_person(p_id, p_new_name)
--     name を p_new_name に変え、旧 name を aliases に移す（旧名でも検索・照合できるように）。
--     p_new_name が aliases に入っていたら、そこからは外す（name と aliases に同じ名前を持たない）。
--     旧 name と新 name が正規化すると同じ（空白・全角半角・カナの違いだけ）なら、表記だけ直して aliases には足さない。
--   他の人と名前がかぶる場合も変更はする。かぶった人は same_name_people で返す（チャット側で遥希に知らせる）。
-- 0070 / 0071 と同じく anon / authenticated からは実行できない（アプリは service_role 経由で使わない。チャットのSQL実行専用）。

create or replace function network_rename_person(p_id uuid, p_new_name text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  cur network_people;
  new_name text := btrim(p_new_name);
  k_new text := network_norm(p_new_name);
  others jsonb;
begin
  if p_id is null then
    raise exception 'p_id は必須です';
  end if;
  if k_new is null then
    raise exception '新しい名前が空です';
  end if;

  select * into cur from network_people where id = p_id for update;
  if cur.id is null then
    raise exception 'id % の人は存在しません', p_id;
  end if;

  if cur.name = new_name then
    return jsonb_build_object('status', 'unchanged', 'id', cur.id, 'name', cur.name, 'aliases', to_jsonb(cur.aliases));
  end if;

  update network_people set
    name = new_name,
    aliases = (
      -- 新しい名前と同じもの（正規化後）を除いた既存の aliases ＋ 旧 name（まだ無ければ）
      select coalesce(array_agg(a order by ord), '{}')
      from (
        select a, ord from unnest(cur.aliases) with ordinality as t(a, ord)
        where network_norm(a) is distinct from k_new
        union all
        select cur.name, 1000000
        where network_norm(cur.name) is distinct from k_new
          and not exists (select 1 from unnest(cur.aliases) x where network_norm(x) = network_norm(cur.name))
      ) s
    )
  where id = p_id
  returning * into cur;

  select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'group_name', p.group_name) order by p.created_at), '[]'::jsonb)
    into others
  from network_resolve(new_name) p
  where p.id <> p_id;

  return jsonb_build_object(
    'status', 'renamed',
    'id', cur.id,
    'name', cur.name,
    'aliases', to_jsonb(cur.aliases),
    'same_name_people', others
  );
end;
$$;

revoke execute on function network_rename_person(uuid, text) from public, anon, authenticated;

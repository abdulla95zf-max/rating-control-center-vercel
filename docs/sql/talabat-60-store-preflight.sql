-- READ ONLY. Registry check for the Talabat 60-store account. Prepared 2026-12-26; not run against Production.
-- Returns no ratings, orders, credentials or user names. How to read it: docs/TALABAT-60-STORE-RCC.md
BEGIN READ ONLY;

-- 1. The six affected stores. outcome must be MISSING or READY for the two Al Salamah stores before registration.
WITH expected(store_id,brand,canonical_key,scope) AS (VALUES
 ('1127440','Kabab Fareej','kabab fareej|al salamah a','ADD'),
 ('688684','Kabab Mahaleey','kabab mahaleey|al salamah a','ADD'),
 ('1125665','Kabab Al Sham',NULL,'FUJAIRAH'),
 ('1125666','FRB Shawarma',NULL,'FUJAIRAH'),
 ('790596','Kabab Al Sham',NULL,'CLOSED'),
 ('790760','Kabab Al Sham',NULL,'CLOSED')),
wanted AS (SELECT e.*,t.source_type,t.source_id FROM expected e
 CROSS JOIN LATERAL (VALUES ('rating:talabat','TB_AE;'||e.store_id),('performance:talabat',e.store_id)) t(source_type,source_id))
SELECT w.scope,w.store_id,w.source_type,s.source_name,b.id AS branch_id,b.canonical_key,b.display_name,b.active,
 CASE WHEN s.source_id IS NULL THEN 'MISSING'
  WHEN b.brand<>w.brand OR b.canonical_key<>coalesce(w.canonical_key,b.canonical_key) THEN 'CONFLICT'
  WHEN NOT b.active THEN 'INACTIVE' ELSE 'READY' END AS outcome
FROM wanted w LEFT JOIN dashboard_branch_sources s USING(source_type,source_id) LEFT JOIN dashboard_branches b ON b.id=s.branch_id
ORDER BY w.scope,w.store_id,w.source_type;

-- 2. Branch records that already occupy, or could duplicate, the two Al Salamah records. Expected before registration: no rows.
SELECT b.id AS branch_id,b.canonical_key,b.brand,b.display_name,b.active,count(s.source_id)::int AS sources,
 CASE WHEN b.canonical_key IN ('kabab fareej|al salamah a','kabab mahaleey|al salamah a')
  THEN CASE WHEN b.active THEN 'EXPECTED_KEY' ELSE 'EXPECTED_KEY_INACTIVE' END
  WHEN b.brand='Other' THEN 'REGISTERED_AS_OTHER' ELSE 'REVIEW_NAME' END AS finding
FROM dashboard_branches b LEFT JOIN dashboard_branch_sources s ON s.branch_id=b.id
WHERE b.canonical_key ILIKE '%mahal%' OR (b.brand IN ('Kabab Fareej','Other') AND b.canonical_key ~* 'sal+ama')
GROUP BY b.id ORDER BY b.canonical_key;

-- 3. Every platform attached to the branch records of the closed and Fujairah stores.
-- Deactivating a branch hides all sources listed for it, not only Talabat.
SELECT b.id AS branch_id,b.canonical_key,b.active,s.source_type,s.source_id,s.source_name
FROM dashboard_branches b JOIN dashboard_branch_sources s ON s.branch_id=b.id
WHERE b.id IN (SELECT branch_id FROM dashboard_branch_sources WHERE (source_type,source_id) IN (
 ('rating:talabat','TB_AE;790596'),('performance:talabat','790596'),('rating:talabat','TB_AE;790760'),('performance:talabat','790760'),
 ('rating:talabat','TB_AE;1125665'),('performance:talabat','1125665'),('rating:talabat','TB_AE;1125666'),('performance:talabat','1125666')))
ORDER BY b.canonical_key,s.source_type,s.source_id;

-- 4. Separate records of the same two brands that may be the same place on another platform.
SELECT b.id AS branch_id,b.canonical_key,b.active,array_agg(DISTINCT s.source_type) FILTER (WHERE s.source_id IS NOT NULL) AS source_types
FROM dashboard_branches b LEFT JOIN dashboard_branch_sources s ON s.branch_id=b.id
WHERE (b.brand='Kabab Al Sham' AND b.canonical_key ~* 'dar?frah|mushrif|abu ?dhabi|jimi|al ain|fujairah|industrial area$')
 OR (b.brand='FRB Shawarma' AND b.canonical_key ~* 'fujairah|taween')
GROUP BY b.id ORDER BY b.canonical_key;

-- 5. Reviews registration. A store missing here is skipped by the Reviews collector.
SELECT v.code,r.store_name FROM (VALUES ('TB_AE;1127440'),('TB_AE;688684'),('TB_AE;1125665'),('TB_AE;1125666'),('TB_AE;790596'),('TB_AE;790760')) v(code)
LEFT JOIN talabat_review_branches r ON r.global_vendor_code=v.code ORDER BY v.code;

ROLLBACK;

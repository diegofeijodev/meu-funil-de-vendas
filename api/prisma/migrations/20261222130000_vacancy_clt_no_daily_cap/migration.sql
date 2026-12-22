-- Vagas fixas (CLT) sem limite por dia: `clt_daily_cap` nulo = sem limite; com limite, de 1 a 100.
-- Vale já para quem ficou sem limite nas diárias (pedido do dono, 22/12/2026); as outras empresas ficam como estão.
ALTER TABLE "vacancy_story_settings" ALTER COLUMN "clt_daily_cap" DROP NOT NULL;
ALTER TABLE "vacancy_story_settings" DROP CONSTRAINT "vacancy_story_settings_clt_daily_cap_check";
ALTER TABLE "vacancy_story_settings" ADD CONSTRAINT "vacancy_story_settings_clt_daily_cap_check" CHECK (clt_daily_cap BETWEEN 1 AND 100);
UPDATE "vacancy_story_settings" SET "clt_daily_cap" = NULL WHERE "daily_cap" IS NULL;

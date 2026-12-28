-- Removes the Gemini hip analysis cache. Does not change auction hips or Stayblz AI usage.
begin;

drop table if exists public.hip_ai_analysis;

notify pgrst, 'reload schema';
commit;

-- 010: card payments only (Paddle, seller "FollowFK"). Bank transfer is switched off for good:
-- the owner's bank details are wiped and users can no longer submit bank payments.
update public.pay_settings
   set enabled = false, bank_name = '', account_title = '', account_number = '', iban = '', note = ''
 where id = 1;
revoke execute on function public.submit_payment from authenticated, anon, public;

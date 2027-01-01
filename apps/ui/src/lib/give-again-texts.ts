/**
 * Give again of a mandate given on a device that is no longer in the account: what of the old one this computer could not fill in.
 * Said on the page where the person fills it in, so an empty field is never read as "it was empty".
 */
export const OLD_LIMITS_UNREAD = 'Your old limits could not be checked. The values below are not your old ones: set them again.';
export const OLD_SCOPE_UNREAD = 'What your old mandate was narrowed to, for example certain recipients, could not be checked on this computer. Set it again below: an empty field narrows nothing.';
export const OLD_INTENT_UNREAD = 'This computer could not read and check your old text. Write it again.';
/** In place of the three above: the server has another version of this mandate than the one this computer last checked. */
export const OLD_OTHER_THAN_SEEN = 'The server has another version of this mandate than the one this computer last checked, so nothing of your old mandate is filled in. Set everything again yourself: the limits, what it is narrowed to, how long it lasts, and the text. An empty field narrows nothing. If you did not change this mandate, end it.';

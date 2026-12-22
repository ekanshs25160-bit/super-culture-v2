import { Router } from 'express';
import { musicController, getArtist } from '../controllers/musicController.js';
import { streamRateLimiter, tagsRateLimiter } from '../middleware/rateLimiters.js';

const router = Router();

const searchTracks = (req: any, res: any) => musicController.search(req, res);

router.get('/search', searchTracks);
router.get('/suggestions', tagsRateLimiter, (req, res) => musicController.getSearchSuggestions(req, res));
router.get('/artist/:name', getArtist);
router.post('/stream-url', streamRateLimiter, (req, res) => musicController.getStreamUrl(req, res));
router.route('/stream/:videoId')
  .get(streamRateLimiter, (req, res) => musicController.stream(req, res))
  .head(streamRateLimiter, (req, res) => musicController.stream(req, res));
router.get('/up-next/:videoId', (req, res) => musicController.getUpNext(req, res));
router.get('/tags', tagsRateLimiter, (req, res) => musicController.getTrackTags(req, res));
router.get('/lyrics/search', tagsRateLimiter, (req, res) => musicController.searchLyrics(req, res));
router.get('/lyrics', tagsRateLimiter, (req, res) => musicController.getLyrics(req, res));
router.get('/home-shelves', (req, res) => musicController.getHomeShelves(req, res));
router.post('/import', (req, res) => musicController.importTracklist(req, res));

export default router;

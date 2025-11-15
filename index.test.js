const request = require('supertest');
const { app, server } = require('./index');
const axios = require('axios');

jest.mock('axios');

describe('API Endpoints', () => {
  afterAll((done) => {
    if (server) {
      server.close(done);
    } else {
      done();
    }
  });

  const mockHtml = `
    <html>
      <body>
        Last Updated at 10:00 AM On 15/11/2025
        Party Wise Results
        <div>Party A 1 2 3</div>
        <div>Party B 4 5 9</div>
        Constituency Wise Results
        <a href="c1.html">Constituency 1 - 101</a>
        <a href="c2.html">Constituency 2 - 102</a>
      </body>
    </html>
  `;

  beforeEach(() => {
    axios.get.mockResolvedValue({ data: mockHtml });
  });

  describe('GET /api/status', () => {
    it('should return status and last updated time', async () => {
      const response = await request(app).get('/api/status');
      expect(response.statusCode).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.lastUpdated).toEqual({
        time: '10:00 AM',
        date: '15/11/2025',
        raw: 'Last Updated at 10:00 AM On 15/11/2025',
      });
    });

    it('should handle fetch errors', async () => {
      axios.get.mockRejectedValue(new Error('Network Error'));
      const response = await request(app).get('/api/status');
      expect(response.statusCode).toBe(500);
      expect(response.body.ok).toBe(false);
      expect(response.body.error).toBe('Network Error');
    });
  });

  describe('GET /api/parties', () => {
    it('should return a list of parties', async () => {
      const response = await request(app).get('/api/parties');
      expect(response.statusCode).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.parties).toHaveLength(2);
      expect(response.body.parties[0].name).toBe('Party A');
      expect(response.body.parties[1].won).toBe(5);
    });
  });

  describe('GET /api/constituencies', () => {
    it('should return a list of constituencies', async () => {
      const response = await request(app).get('/api/constituencies');
      expect(response.statusCode).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.constituencies).toHaveLength(2);
      expect(response.body.constituencies[0].name).toBe('Constituency 1');
      expect(response.body.constituencies[1].id).toBe('102');
    });
  });

  describe('GET /api/constituency/:qid', () => {
    it('should find a constituency by ID', async () => {
      const response = await request(app).get('/api/constituency/101');
      expect(response.statusCode).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.constituency.name).toBe('Constituency 1');
    });

    it('should find a constituency by name', async () => {
      const response = await request(app).get('/api/constituency/Constituency 2');
      expect(response.statusCode).toBe(200);
      expect(response.body.ok).toBe(true);
      expect(response.body.constituency.name).toBe('Constituency 2');
    });

    it('should return 404 for a non-existent constituency', async () => {
      const response = await request(app).get('/api/constituency/999');
      expect(response.statusCode).toBe(404);
      expect(response.body.ok).toBe(false);
    });
  });

  describe('GET /api/proxy', () => {
    it('should proxy content from a URL', async () => {
      axios.get.mockResolvedValue({ data: 'proxied content' });
      const response = await request(app).get('/api/proxy?url=http://example.com');
      expect(response.statusCode).toBe(200);
      expect(response.text).toBe('proxied content');
    });

    it('should return 400 if URL is missing', async () => {
      const response = await request(app).get('/api/proxy');
      expect(response.statusCode).toBe(400);
      expect(response.body.error).toBe('missing url');
    });
  });
});
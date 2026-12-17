import { ApiError } from '../api/validation.mjs';

const iso = value => !value ? null : value instanceof Date ? value.toISOString()
  : /^\d{4}-\d{2}-\d{2} /.test(String(value)) ? String(value).replace(' ', 'T') + 'Z' : String(value);

/** Reuses platform tables; never reads hashes for the directory or creates a second user registry. */
export class TechnologyUsersStore {
  constructor(platform) { this.platform = platform; }

  async passwordFlags(ids) {
    if (!ids.length) return new Map();
    const rows = await this.platform.rows(`SELECT id, (COALESCE(password_hash, '') <> '') AS configured
      FROM platform_users WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    return new Map(rows.map(row => [row.id, Boolean(Number(row.configured))]));
  }

  async activity(id) {
    const login = await this.platform.one(`SELECT at FROM platform_audit
      WHERE actor_id = ? AND action = 'auth.login' ORDER BY at DESC LIMIT 1`, [id]);
    const sessions = await this.platform.one(`SELECT COUNT(*) AS n FROM platform_sessions
      WHERE user_id = ? AND expires_at > UTC_TIMESTAMP(3)`, [id]);
    return { lastLoginAt: iso(login?.at), activeSessions: Number(sessions?.n ?? 0) };
  }

  async resetPassword(target, hash, actor) {
    return this.platform.transaction(async connection => {
      // Revalidate the operator under lock, including the hash used for reauthentication.
      const [[operator]] = await connection.execute(
        'SELECT id, role, active, password_hash FROM platform_users WHERE id = ? FOR UPDATE', [actor._id]);
      if (!operator || !Number(operator.active) || operator.role !== 'admin'
        || operator.password_hash !== actor.passwordHash) {
        throw new ApiError(403, 'FORBIDDEN', 'Sua autorização mudou. Entre novamente.');
      }
      const [[person]] = await connection.execute(`SELECT u.id, u.role, u.email, u.password_hash, p.username
        FROM platform_users u LEFT JOIN platform_user_profiles p ON p.user_id = u.id
        WHERE u.id = ? FOR UPDATE`, [target._id]);
      if (!person) throw new ApiError(404, 'NOT_FOUND', 'Usuário não encontrado');
      if (person.id === actor._id || person.role === 'admin') {
        throw new ApiError(403, 'PROTECTED_ADMIN', 'Contas administradoras alteram a senha pelo próprio perfil.');
      }
      if (!person.email && !person.username) {
        throw new ApiError(409, 'USER_ACCESS_PENDING', 'Cadastre um e-mail ou usuário antes de redefinir a senha.');
      }
      if ((person.password_hash ?? null) !== (target.passwordHash ?? null)) {
        throw new ApiError(409, 'STALE_PASSWORD', 'A senha foi alterada. Reabra o cadastro antes de continuar.');
      }
      // A scoped administrator cannot take over a participant of a protected company.
      const [[restricted]] = await connection.execute(`SELECT 1 FROM platform_client_visibility_members target
        WHERE target.user_id = ? AND NOT EXISTS (SELECT 1 FROM platform_client_visibility_members actor
          WHERE actor.client_id = target.client_id AND actor.user_id = ?) LIMIT 1`, [target._id, actor._id]);
      if (restricted) throw new ApiError(403, 'USER_PROVISION_FORBIDDEN', 'Sem permissão para redefinir o acesso deste participante.');
      const [sessions] = await connection.execute('SELECT id FROM platform_sessions WHERE user_id = ?', [target._id]);
      const now = new Date();
      await connection.execute('UPDATE platform_users SET password_hash = ?, password_changed_at = ?, updated_at = ? WHERE id = ?',
        [hash, now, now, target._id]);
      await connection.execute('DELETE FROM platform_sessions WHERE user_id = ?', [target._id]);
      await this.platform.insertAudit(connection, 'user.password.reset', actor._id, target._id);
      // Session identifiers stay inside the backend and are used only to disconnect realtime clients.
      return sessions.map(row => row.id);
    });
  }
}

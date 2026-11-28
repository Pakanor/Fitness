using ExerciseAPI.Data;
using ExerciseAPI.DTOs;
using ExerciseAPI.Interfaces;
using ExerciseAPI.Models;
using Microsoft.EntityFrameworkCore;

namespace ExerciseAPI.Services
{
    public class SessionStateException : InvalidOperationException
    {
        public SessionStateException(string message) : base(message) { }
    }

    public class SessionNotFoundException : InvalidOperationException
    {
        public SessionNotFoundException(string message) : base(message) { }
    }

    public class WorkoutSessionService : IWorkoutSessionService
    {
        private readonly AppDbContext _context;
        private readonly IAnalyticsQueue _analyticsQueue;

        public WorkoutSessionService(AppDbContext context, IAnalyticsQueue analyticsQueue)
        {
            _context = context;
            _analyticsQueue = analyticsQueue;
        }

        public Task<WorkoutSession?> GetSessionByDate(int userId, DateTime date)
        {
            var target = DateTime.SpecifyKind(date, DateTimeKind.Utc).Date;
            return _context.WorkoutSessions
                .Include(s => s.Exercises)
                    .ThenInclude(e => e.Sets)
                .Where(s => s.UserId == userId && s.Date == target && s.Exercises.Any())
                .FirstOrDefaultAsync();
        }

        public Task<WorkoutSession?> GetSessionById(int sessionId, int userId)
        {
            return _context.WorkoutSessions
                .Include(s => s.Template)
                .Include(s => s.Exercises)
                    .ThenInclude(e => e.Sets)
                .FirstOrDefaultAsync(s => s.Id == sessionId && s.UserId == userId);
        }

        public Task<WorkoutSession?> GetActiveSession(int userId)
        {
            return _context.WorkoutSessions
                .Include(s => s.Exercises)
                    .ThenInclude(e => e.Sets)
                .Where(s => s.UserId == userId && s.Status == WorkoutStatus.InProgress)
                .OrderByDescending(s => s.Date)
                .FirstOrDefaultAsync();
        }

        public Task<List<WorkoutSession>> GetIncompleteSessions(int userId)
        {
            return _context.WorkoutSessions
                .Include(s => s.Exercises)
                    .ThenInclude(e => e.Sets)
                .Include(s => s.Template)
                .Where(s => s.UserId == userId
                    && s.Status != WorkoutStatus.Completed
                    && s.Exercises.Any())
                .OrderByDescending(s => s.Date)
                .ToListAsync();
        }

        public async Task<WorkoutSession> CreateFromTemplate(int userId, int templateId, DateTime date)
        {
            var target = DateTime.SpecifyKind(date, DateTimeKind.Utc).Date;

            var template = await _context.WorkoutTemplates
                .Include(t => t.TemplateExercises)
                .FirstOrDefaultAsync(t => t.Id == templateId && t.UserId == userId);

            if (template == null)
                throw new SessionNotFoundException("Szablon nie istnieje.");

            if (!template.TemplateExercises.Any())
                throw new SessionStateException("Szablon nie zawiera żadnych ćwiczeń.");

            return await AddExercisesToDate(
                userId,
                target,
                template.TemplateExercises.OrderBy(te => te.Order).Select(te => te.ExerciseId).ToList(),
                template.Id,
                WorkoutStartMode.FromTemplate);
        }

        public Task<WorkoutSession> AddExercisesToDate(int userId, DateTime date, List<int> exerciseIds)
        {
            return AddExercisesToDate(userId, date, exerciseIds, null, WorkoutStartMode.Manual);
        }

        private async Task<WorkoutSession> AddExercisesToDate(
            int userId,
            DateTime date,
            List<int> exerciseIds,
            int? templateId,
            WorkoutStartMode startMode)
        {
            if (date == default)
                throw new SessionStateException("Data treningu jest wymagana.");

            if (exerciseIds.Count == 0)
                throw new SessionStateException("Dodaj co najmniej jedno ćwiczenie.");

            var existingExerciseIds = await _context.Exercises
                .Where(e => exerciseIds.Contains(e.Id))
                .Select(e => e.Id)
                .Distinct()
                .ToListAsync();
            if (exerciseIds.Except(existingExerciseIds).Any())
                throw new SessionNotFoundException("Niepoprawne ćwiczenie.");

            var target = DateTime.SpecifyKind(date.Date, DateTimeKind.Utc);
            var session = await _context.WorkoutSessions
                .Include(s => s.Exercises)
                    .ThenInclude(e => e.Sets)
                .FirstOrDefaultAsync(s => s.UserId == userId && s.Date == target);

            var now = DateTime.UtcNow;
            if (session?.Status == WorkoutStatus.Completed)
            {
                session.Status = WorkoutStatus.InProgress;
                session.CompletedAt = null;
                session.UpdatedAt = now;
                session.TotalVolume = CalculateVolume(session);

                foreach (var existingExercise in session.Exercises)
                    existingExercise.Status = WorkoutStatus.InProgress;
            }

            if (session == null)
            {
                session = new WorkoutSession
                {
                    UserId = userId,
                    Date = target,
                    Status = WorkoutStatus.Planned,
                    TemplateId = templateId,
                    StartMode = startMode,
                    TotalVolume = WorkoutSession.EmptyVolume,
                    CreatedAt = now
                };
                _context.WorkoutSessions.Add(session);
            }
            else if (templateId.HasValue && !session.TemplateId.HasValue)
            {
                session.TemplateId = templateId;
            }

            session.UpdatedAt = now;
            foreach (var exerciseId in exerciseIds)
            {
                session.Exercises.Add(new UserExercise
                {
                    UserId = userId,
                    ExerciseId = exerciseId,
                    Date = target,
                    TemplateId = templateId,
                    StartMode = startMode,
                    Status = session.Status,
                    Session = session
                });
            }

            await _context.SaveChangesAsync();
            return session;
        }

        public async Task<WorkoutSession> Start(int userId, int sessionId)
        {
            var session = await GetOwnedSession(userId, sessionId);

            if (session.Status == WorkoutStatus.InProgress)
                return session;

            if (session.Status != WorkoutStatus.Planned)
                throw new SessionStateException("Trening został już zakończony.");

            var now = DateTime.UtcNow;
            session.Status = WorkoutStatus.InProgress;
            session.StartedAt = now;
            session.UpdatedAt = now;

            foreach (var entry in session.Exercises)
                entry.Status = WorkoutStatus.InProgress;

            await _context.SaveChangesAsync();
            return session;
        }

        public async Task<WorkoutSession> Finish(int userId, int sessionId)
        {
            var session = await GetOwnedSession(userId, sessionId);

            if (session.Status == WorkoutStatus.Completed)
                return session;

            if (session.Status != WorkoutStatus.InProgress)
                throw new SessionStateException("Trening można zakończyć dopiero po jego rozpoczęciu.");

            if (session.Exercises.Any(e => !HasCompleteSets(e)))
                throw new SessionStateException("Uzupełnij serie dla każdego ćwiczenia przed zakończeniem treningu.");

            var now = DateTime.UtcNow;
            session.Status = WorkoutStatus.Completed;
            session.CompletedAt = now;
            session.UpdatedAt = now;
            session.TotalVolume = await RecalculateVolume(session);

            foreach (var entry in session.Exercises)
                entry.Status = WorkoutStatus.Completed;

            await _context.SaveChangesAsync();
            return session;
        }

        public async Task<WorkoutSession> Reopen(int userId, int sessionId)
        {
            var session = await GetOwnedSession(userId, sessionId);

            if (session.Status == WorkoutStatus.InProgress)
                return session;

            if (session.Status != WorkoutStatus.Completed)
                throw new SessionStateException("Wznowić można tylko zakończony trening.");

            var now = DateTime.UtcNow;
            session.Status = WorkoutStatus.InProgress;
            session.CompletedAt = null;
            session.UpdatedAt = now;
            session.TotalVolume = CalculateVolume(session);

            foreach (var entry in session.Exercises)
                entry.Status = WorkoutStatus.InProgress;

            await _context.SaveChangesAsync();
            return session;
        }

        public async Task<(UserExercise Entry, WorkoutSession Session)> LogSet(int userId, LogSetDto dto, decimal? userWeight = null)
        {
            if (dto == null)
                throw new SessionStateException("Brak danych.");
            
            var session = await _context.WorkoutSessions
                .Include(s => s.Exercises)
                    .ThenInclude(e => e.Sets)
                .FirstOrDefaultAsync(s => s.Id == dto.SessionId && s.UserId == userId);
                
            if (session == null)
                throw new SessionNotFoundException("Trening nie istnieje.");
            
            if (session.Status == WorkoutStatus.Completed)
                throw new SessionStateException("Zakończony trening jest zablokowany do edycji. Użyj opcji 'Wznów trening'.");

            if (session.Status == WorkoutStatus.Planned && session.Date.Date > DateTime.UtcNow.Date)
                throw new SessionStateException("Najpierw rozpocznij trening, aby zapisywać serie.");

            ValidateSets(dto);

            var now = DateTime.UtcNow;
            if (session.Status == WorkoutStatus.Planned)
            {
                session.Status = WorkoutStatus.InProgress;
                session.StartedAt = now;
                foreach (var existingExercise in session.Exercises)
                    existingExercise.Status = WorkoutStatus.InProgress;
            }

            UserExercise entry;

            if (dto.UserExerciseId.HasValue)
            {
                entry = session.Exercises?.FirstOrDefault(e => e.Id == dto.UserExerciseId.Value)
                    ?? throw new SessionNotFoundException("Ćwiczenie nie należy do tego treningu.");

                if (entry.ExerciseId != dto.ExerciseId)
                    throw new SessionStateException("Ćwiczenie nie należy do tego treningu.");

                if (!string.IsNullOrWhiteSpace(dto.Notes))
                {
                    var trimmed = dto.Notes.Trim();
                    entry.Notes = trimmed.Length > 200 ? trimmed.Substring(0, 200) : trimmed;
                }
                else if (dto.Notes == "")
                {
                    entry.Notes = null;
                }
            }
            else
            {
                var exerciseExists = await _context.Exercises.AnyAsync(e => e.Id == dto.ExerciseId);
                if (!exerciseExists)
                    throw new SessionStateException("Niepoprawne ćwiczenie.");

                entry = new UserExercise
                {
                    UserId = userId,
                    ExerciseId = dto.ExerciseId,
                    Date = session.Date,
                    Session = session,
                    TemplateId = session.TemplateId,
                    StartMode = session.StartMode,
                    Status = WorkoutStatus.InProgress,
                    SupersetGroupId = dto.SupersetGroupId
                };

                if (!string.IsNullOrWhiteSpace(dto.Notes))
                {
                    var trimmed = dto.Notes.Trim();
                    entry.Notes = trimmed.Length > 200 ? trimmed.Substring(0, 200) : trimmed;
                }

                session.Exercises ??= new List<UserExercise>();
                session.Exercises.Add(entry);
                _context.UserExercise.Add(entry);
                await _context.SaveChangesAsync();
            }

            var setsToLog = new List<LogSingleSetDto>();
            
            if (dto.Sets != null && dto.Sets.Any())
            {
                setsToLog = dto.Sets;
            }
            else if (dto.Set != null)
            {
                setsToLog.Add(dto.Set);
            }
            else if (dto.SetsCount.HasValue || dto.Reps.HasValue || dto.Weight.HasValue)
            {
                var setCount = dto.SetsCount ?? 1;
                for (int i = 1; i <= setCount; i++)
                {
                    setsToLog.Add(new LogSingleSetDto
                    {
                        SetNumber = i,
                        Reps = dto.Reps ?? 0,
                        Weight = dto.Weight ?? 0,
                        RPE = dto.RPE,
                        SetType = dto.SetType
                    });
                }
            }

            if (dto.UserExerciseId.HasValue)
            {
                var existingSets = await _context.WorkoutSets
                    .Where(s => s.UserExerciseId == entry.Id)
                    .ToListAsync();
                _context.WorkoutSets.RemoveRange(existingSets);
                entry.Sets.Clear();
            }

            if (entry.Sets == null)
                entry.Sets = new List<WorkoutSet>();

            foreach (var setDto in setsToLog.OrderBy(s => s.SetNumber))
            {
                var workoutSet = new WorkoutSet
                {
                    UserExerciseId = entry.Id,
                    SetNumber = setDto.SetNumber,
                    Weight = setDto.Weight,
                    Reps = setDto.Reps,
                    RPE = setDto.RPE,
                    SetType = setDto.SetType,
                    DurationSeconds = setDto.DurationSeconds
                };
                _context.WorkoutSets.Add(workoutSet);
            }

            if (dto.SupersetGroupId.HasValue)
            {
                entry.SupersetGroupId = dto.SupersetGroupId;
            }

            session.UpdatedAt = now;

            await _context.SaveChangesAsync();

            session.TotalVolume = CalculateVolume(session);
            if (session.Exercises.Count > 0 && session.Exercises.All(HasCompleteSets))
            {
                session.Status = WorkoutStatus.Completed;
                session.CompletedAt = now;
                foreach (var completedExercise in session.Exercises)
                    completedExercise.Status = WorkoutStatus.Completed;
            }

            await _context.SaveChangesAsync();

            var evt = new SetRecordedEvent
            {
                UserId = userId,
                SessionId = session.Id,
                UserExerciseId = entry.Id,
                ExerciseId = entry.ExerciseId,
                SessionDate = session.Date,
                UserWeight = userWeight,
                Sets = setsToLog.Select(s => new SetData
                {
                    SetNumber = s.SetNumber,
                    Weight = s.Weight,
                    Reps = s.Reps,
                    RPE = s.RPE,
                    SetType = s.SetType
                }).ToList()
            };

            await _analyticsQueue.EnqueueAsync(evt);

            // Reload entry with sets to ensure we have latest
            await _context.Entry(entry).Collection(e => e.Sets).LoadAsync();

            return (entry, session);
        }

        public async Task<decimal> RecalculateVolume(WorkoutSession session)
        {
            await _context.Entry(session).Collection(s => s.Exercises).LoadAsync();
            foreach (var ex in session.Exercises)
            {
                await _context.Entry(ex).Collection(e => e.Sets).LoadAsync();
            }
            var volume = CalculateVolume(session);
            session.TotalVolume = volume;
            return volume;
        }

        private static decimal CalculateVolume(WorkoutSession session)
        {
            return session.Exercises.Sum(e =>
                e.Sets
                    .Where(s => WorkingSet.Counts(new WorkingSetInput
                    {
                        Weight = s.Weight,
                        Reps = s.Reps,
                        Rpe = s.RPE,
                        SetType = s.SetType
                    }))
                    .Sum(s => s.Weight * s.Reps)
            );
        }

        private static bool HasCompleteSets(UserExercise exercise) =>
            exercise.Sets.Count > 0 && exercise.Sets.All(set => set.Reps > 0);

        private async Task<WorkoutSession> GetOwnedSession(int userId, int sessionId)
        {
            var session = await _context.WorkoutSessions
                .Include(s => s.Exercises)
                    .ThenInclude(e => e.Sets)
                .FirstOrDefaultAsync(s => s.Id == sessionId && s.UserId == userId);

            return session ?? throw new SessionNotFoundException("Trening nie istnieje.");
        }

        private async Task<WorkoutSession> GetOwnedSessionWithSets(int userId, int sessionId)
        {
            return await GetOwnedSession(userId, sessionId);
        }

        private static void ValidateSets(LogSetDto dto)
        {
            var sets = new List<LogSingleSetDto>();

            if (dto.Sets != null && dto.Sets.Any())
            {
                sets = dto.Sets;
            }
            else if (dto.Set != null)
            {
                sets.Add(dto.Set);
            }
            else if (dto.SetsCount.HasValue || dto.Reps.HasValue || dto.Weight.HasValue)
            {
                var setCount = dto.SetsCount ?? 1;
                if (setCount < 1 || setCount > 100)
                    throw new SessionStateException("Liczba serii musi być w zakresie 1-100.");

                for (int i = 1; i <= setCount; i++)
                {
                    sets.Add(new LogSingleSetDto
                    {
                        SetNumber = i,
                        Reps = dto.Reps ?? 0,
                        Weight = dto.Weight ?? 0,
                        RPE = dto.RPE,
                        SetType = dto.SetType
                    });
                }
            }

            if (!sets.Any())
                throw new SessionStateException("Brak serii do zapisania.");

            var seenNumbers = new HashSet<int>();
            foreach (var set in sets)
            {
                if (set.SetNumber < 1 || set.SetNumber > 100)
                    throw new SessionStateException($"Numer serii {set.SetNumber} poza zakresem 1-100.");

                if (!seenNumbers.Add(set.SetNumber))
                    throw new SessionStateException($"Powtórzony numer serii: {set.SetNumber}.");

                if (set.Reps < 0 || set.Reps > 1000)
                    throw new SessionStateException($"Nieprawidłowa liczba powtórzeń w serii {set.SetNumber}.");

                if (set.Weight < 0 || set.Weight > 1000)
                    throw new SessionStateException($"Nieprawidłowy ciężar w serii {set.SetNumber}.");

                if (set.RPE.HasValue && (set.RPE < 1 || set.RPE > 10))
                    throw new SessionStateException($"RPE w serii {set.SetNumber} musi być w zakresie 1-10.");

                if (set.SetType == Models.SetType.Warmup && set.Weight == 0 && set.Reps == 0)
                    throw new SessionStateException($"Seria {set.SetNumber} musi mieć ciężar lub powtórzenia.");
            }
        }
    }
}

import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import type {
  ExerciseByBodyPart,
  ExerciseSearchResult,
  SessionExerciseDto,
  WorkoutSessionResponseDto,
  WorkoutTemplatesForStartDto,
} from '@/types'
import type { ExerciseMatch } from '@/lib/api/ai'
import * as W from '@/lib/api/workouts'
import * as templatesApi from '@/lib/api/templates'
import { ApiError } from '@/lib/api/client'
import { ExercisePicker } from '@/components/ExercisePicker'
import AITrainerDrawer from '@/features/ai-trainer/AITrainerDrawer'

interface SetRow {
  weight: string
  reps: string
  rpe: string
  setType: string
}

const DEFAULT_SET_COUNT = 3

function formatLocalDate(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function rowsForExercise(exercise: SessionExerciseDto): SetRow[] {
  if (exercise.sets.length > 0) {
    return exercise.sets.map(set => ({
      weight: String(set.weight),
      reps: String(set.reps),
      rpe: set.rpe == null ? '' : String(set.rpe),
      setType: set.setType,
    }))
  }

  return Array.from({ length: DEFAULT_SET_COUNT }, () => ({
    weight: '',
    reps: '',
    rpe: '',
    setType: 'Normal',
  }))
}

function suggestedRows(match: ExerciseMatch | undefined, exercise: SessionExerciseDto): SetRow[] {
  if (!match?.suggestedSets.length) return rowsForExercise(exercise)

  return match.suggestedSets.map(set => ({
    weight: String(set.weight),
    reps: String(set.reps),
    rpe: set.rpe == null ? '' : String(set.rpe),
    setType: 'Normal',
  }))
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback
}

function shiftDate(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00`)
  shifted.setDate(shifted.getDate() + days)
  return formatLocalDate(shifted)
}

export default function PlansPage() {
  const [selectedDate, setSelectedDate] = useState(() => formatLocalDate(new Date()))
  const [workout, setWorkout] = useState<WorkoutSessionResponseDto | null>(null)
  const [templates, setTemplates] = useState<WorkoutTemplatesForStartDto[]>([])
  const [rowsByExercise, setRowsByExercise] = useState<Record<number, SetRow[]>>({})
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({})
  const [pageError, setPageError] = useState<string | null>(null)
  const [loadingDay, setLoadingDay] = useState(true)
  const [loadingTemplates, setLoadingTemplates] = useState(false)
  const [savingExerciseId, setSavingExerciseId] = useState<number | null>(null)
  const [deletingExerciseId, setDeletingExerciseId] = useState<number | null>(null)
  const [addingTemplateId, setAddingTemplateId] = useState<number | null>(null)
  const [editingExerciseIds, setEditingExerciseIds] = useState<Set<number>>(() => new Set())
  const [pickerOpen, setPickerOpen] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false)

  const today = formatLocalDate(new Date())
  const isFutureDate = selectedDate > today
  const allExercisesComplete = Boolean(workout?.exercises.length)
    && (workout?.exercises.every(exercise =>
      exercise.sets.length > 0 && exercise.sets.every(set => set.reps > 0),
    ) ?? false)
  const dayCompleted = workout?.status === 'completed' && allExercisesComplete
  const completedExerciseCount = workout?.exercises.filter(exercise =>
    exercise.sets.length > 0 && exercise.sets.every(set => set.reps > 0),
  ).length ?? 0

  useEffect(() => {
    const controller = new AbortController()
    let mounted = true
    setLoadingDay(true)
    setPageError(null)
    setWorkout(null)
    setRowsByExercise({})
    setRowErrors({})
    setEditingExerciseIds(new Set())

    W.getWorkoutsByDate(selectedDate, controller.signal)
      .then(result => {
        if (mounted) setWorkout(result)
      })
      .catch(error => {
        if (!mounted) return
        if (error instanceof ApiError && error.status === 404) {
          setWorkout(null)
          return
        }
        setPageError(errorMessage(error, 'Nie udało się załadować treningu dla wybranego dnia.'))
      })
      .finally(() => {
        if (mounted) setLoadingDay(false)
      })

    return () => {
      mounted = false
      controller.abort()
    }
  }, [selectedDate])

  const setWorkoutAndInitializeRows = (
    updatedWorkout: WorkoutSessionResponseDto,
    previousWorkout: WorkoutSessionResponseDto | null,
    matches: ExerciseMatch[] = [],
  ) => {
    const existingIds = new Set(previousWorkout?.exercises.map(exercise => exercise.userExerciseId) ?? [])
    setWorkout(updatedWorkout)
    setRowsByExercise(previousRows => {
      const nextRows = { ...previousRows }
      for (const exercise of updatedWorkout.exercises) {
        if (!existingIds.has(exercise.userExerciseId)) {
          nextRows[exercise.userExerciseId] = suggestedRows(
            matches.find(match => match.dbId === exercise.exerciseId),
            exercise,
          )
        }
      }
      return nextRows
    })
  }

  const addExercisesToSelectedDate = async (exerciseIds: number[], matches: ExerciseMatch[] = []) => {
    if (exerciseIds.length === 0) {
      setPageError('Nie znaleziono ćwiczeń do dodania.')
      return
    }

    setPageError(null)
    try {
      const updatedWorkout = await W.addExercisesToDate(selectedDate, exerciseIds)
      setWorkoutAndInitializeRows(updatedWorkout, workout, matches)
    } catch (error) {
      setPageError(errorMessage(error, 'Nie udało się dodać ćwiczenia do wybranego dnia.'))
    }
  }

  const handleManualSelect = (exercise: ExerciseSearchResult | ExerciseByBodyPart) => {
    setPickerOpen(false)
    void addExercisesToSelectedDate([exercise.id])
  }

  const handleAiSave = (matches: ExerciseMatch[]) => {
    void addExercisesToSelectedDate(matches.map(match => match.dbId), matches)
  }

  const openTemplatePicker = async () => {
    setTemplatePickerOpen(true)
    setPageError(null)
    setLoadingTemplates(true)
    try {
      setTemplates(await templatesApi.getWorkoutStartTemplates())
    } catch (error) {
      setPageError(errorMessage(error, 'Nie udało się załadować szablonów.'))
      setTemplatePickerOpen(false)
    } finally {
      setLoadingTemplates(false)
    }
  }

  const handleAddTemplate = async (templateId: number) => {
    setAddingTemplateId(templateId)
    setPageError(null)
    try {
      const updatedWorkout = await templatesApi.startWorkoutFromTemplate(templateId, selectedDate)
      setWorkoutAndInitializeRows(updatedWorkout, workout)
      setTemplatePickerOpen(false)
    } catch (error) {
      setPageError(errorMessage(error, 'Nie udało się dodać szablonu do wybranego dnia.'))
    } finally {
      setAddingTemplateId(null)
    }
  }

  const resizeRows = (exercise: SessionExerciseDto, requestedCount: number) => {
    const count = Math.max(1, Math.min(20, requestedCount || 1))
    const currentRows = rowsByExercise[exercise.userExerciseId] ?? rowsForExercise(exercise)
    setRowsByExercise(previous => ({
      ...previous,
      [exercise.userExerciseId]: Array.from({ length: count }, (_, index) =>
        currentRows[index] ?? { weight: '', reps: '', rpe: '', setType: 'Normal' },
      ),
    }))
    setRowErrors(previous => ({ ...previous, [exercise.userExerciseId]: '' }))
  }

  const updateRow = (exerciseId: number, rowIndex: number, field: keyof SetRow, value: string) => {
    setRowsByExercise(previous => {
      const rows = [...(previous[exerciseId] ?? [])]
      rows[rowIndex] = { ...rows[rowIndex], [field]: value }
      return { ...previous, [exerciseId]: rows }
    })
    setRowErrors(previous => ({ ...previous, [exerciseId]: '' }))
  }

  const cancelEditingExercise = (exercise: SessionExerciseDto) => {
    setRowsByExercise(previous => ({
      ...previous,
      [exercise.userExerciseId]: rowsForExercise(exercise),
    }))
    setRowErrors(previous => ({ ...previous, [exercise.userExerciseId]: '' }))
    setEditingExerciseIds(previous => {
      const next = new Set(previous)
      next.delete(exercise.userExerciseId)
      return next
    })
  }

  const saveExerciseSets = async (exercise: SessionExerciseDto) => {
    if (!workout) return
    const rows = rowsByExercise[exercise.userExerciseId] ?? rowsForExercise(exercise)
    const allRowsComplete = rows.length > 0 && rows.every(row => {
      const weight = Number(row.weight)
      const reps = Number(row.reps)
      const rpe = row.rpe.trim() ? Number(row.rpe) : null
      return row.weight.trim() !== ''
        && row.reps.trim() !== ''
        && Number.isFinite(weight)
        && weight >= 0
        && Number.isFinite(reps)
        && reps > 0
        && (rpe == null || (Number.isFinite(rpe) && rpe >= 1 && rpe <= 10))
    })

    if (!allRowsComplete) {
      setRowErrors(previous => ({
        ...previous,
        [exercise.userExerciseId]: 'Uzupełnij ciężar i powtórzenia w każdej serii przed zapisaniem.',
      }))
      return
    }

    setSavingExerciseId(exercise.userExerciseId)
    setPageError(null)
    setRowErrors(previous => ({ ...previous, [exercise.userExerciseId]: '' }))
    try {
      if (workout.status === 'completed') {
        const reopenedWorkout = await W.reopenWorkout(workout.id)
        setWorkout(reopenedWorkout)
      }

      const result = await W.logSet({
        sessionId: workout.id,
        userExerciseId: exercise.userExerciseId,
        exerciseId: exercise.exerciseId,
        setType: 'Normal',
        sets: rows.map((row, index) => ({
          setNumber: index + 1,
          weight: Number(row.weight),
          reps: Number(row.reps),
          rpe: row.rpe.trim() ? Number(row.rpe) : null,
          setType: row.setType,
        })),
      })
      setWorkout(result.session)
      setRowsByExercise(previous => ({
        ...previous,
        [exercise.userExerciseId]: rows,
      }))
      setEditingExerciseIds(previous => {
        const next = new Set(previous)
        next.delete(exercise.userExerciseId)
        return next
      })
    } catch (error) {
      setPageError(errorMessage(error, 'Nie udało się zapisać serii.'))
    } finally {
      setSavingExerciseId(null)
    }
  }

  const deleteExercise = async (exercise: SessionExerciseDto) => {
    if (!workout || !window.confirm(`Usunąć ćwiczenie „${exercise.exerciseName}” z tego dnia?`)) return

    setDeletingExerciseId(exercise.userExerciseId)
    setPageError(null)
    try {
      await W.deleteWorkoutExercise(exercise.userExerciseId)
      const remainingExercises = workout.exercises.filter(
        item => item.userExerciseId !== exercise.userExerciseId,
      )
      setWorkout(remainingExercises.length > 0
        ? { ...workout, exercises: remainingExercises, exerciseCount: remainingExercises.length }
        : null)
      setRowsByExercise(previous => {
        const next = { ...previous }
        delete next[exercise.userExerciseId]
        return next
      })
      setEditingExerciseIds(previous => {
        const next = new Set(previous)
        next.delete(exercise.userExerciseId)
        return next
      })
    } catch (error) {
      setPageError(errorMessage(error, 'Nie udało się usunąć ćwiczenia.'))
    } finally {
      setDeletingExerciseId(null)
    }
  }

  const statusLabel = workout?.status === 'completed'
    ? dayCompleted ? 'Ukończony' : 'Wymaga uzupełnienia'
    : workout?.status === 'in_progress'
      ? 'W trakcie'
      : workout
        ? 'Zaplanowany'
        : 'Brak treningu'

  return (
    <section className="space-y-4 pb-8">
      <header className="flex items-center justify-between gap-3">
        <div>
          <p className="font-mono text-xs uppercase tracking-wide text-ink-dim">04A / 04B</p>
          <h1 className="font-display text-2xl font-bold">Trening</h1>
        </div>
        <Link to="/trening/szablony" className="rounded-inner bg-surface-2 px-3 py-2 text-sm font-medium">
          Moje szablony
        </Link>
      </header>

      <div className="card flex items-center justify-between gap-3 p-3">
        <button
          type="button"
          aria-label="Poprzedni dzień"
          onClick={() => setSelectedDate(date => shiftDate(date, -1))}
          className="rounded-inner bg-surface-2 px-3 py-2 text-lg"
        >
          ‹
        </button>
        <label className="flex flex-1 flex-col items-center gap-1 text-center">
          <span className="text-xs text-ink-dim">Dzień treningowy</span>
          <input
            type="date"
            aria-label="Data treningu"
            value={selectedDate}
            onChange={event => {
              if (event.target.value) setSelectedDate(event.target.value)
            }}
            className="rounded-inner border border-rule bg-surface px-2 py-1 text-sm"
          />
          <span className="text-sm font-medium">
            {new Date(`${selectedDate}T00:00:00`).toLocaleDateString('pl-PL', {
              weekday: 'long',
              day: 'numeric',
              month: 'long',
              year: 'numeric',
            })}
          </span>
        </label>
        <button
          type="button"
          aria-label="Następny dzień"
          onClick={() => setSelectedDate(date => shiftDate(date, 1))}
          className="rounded-inner bg-surface-2 px-3 py-2 text-lg"
        >
          ›
        </button>
      </div>

      {pageError && (
        <div className="rounded-inner bg-red-100 border border-red-300 px-3 py-2 text-sm text-red-800" role="alert">
          {pageError}
        </div>
      )}

      <div className="card space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-display text-lg font-bold">Trening dnia</h2>
            {workout?.templateName && <p className="text-sm text-ink-dim">{workout.templateName}</p>}
          </div>
          <span className="rounded-pill bg-surface-2 px-3 py-1 text-xs font-medium">
            {statusLabel}
          </span>
        </div>

        {loadingDay ? (
          <p className="py-4 text-center text-sm text-ink-dim">Ładowanie treningu...</p>
        ) : !workout ? (
          <p className="py-4 text-center text-sm text-ink-dim">
            Brak ćwiczeń na ten dzień. Dodaj ćwiczenie, wybierz szablon albo poproś AI o propozycję.
          </p>
        ) : (
          <>
            <p className="text-xs text-ink-dim">
              Ukończone ćwiczenia: {completedExerciseCount}/{workout.exercises.length}
            </p>
            <ul className="space-y-3">
              {workout.exercises.map(exercise => {
                const rows = rowsByExercise[exercise.userExerciseId] ?? rowsForExercise(exercise)
                const isEditing = editingExerciseIds.has(exercise.userExerciseId)
                const exerciseCompleted = exercise.sets.length > 0
                  && exercise.sets.every(set => set.reps > 0)

                return (
                  <li key={exercise.userExerciseId} className="rounded-inner border border-rule p-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <h3 className="font-medium">{exercise.exerciseName}</h3>
                        <p className="text-xs text-ink-dim">{exercise.category}</p>
                      </div>
                      <span className={`shrink-0 rounded-pill px-2 py-1 text-xs ${
                        exerciseCompleted ? 'bg-green-100 text-green-800' : 'bg-surface-2 text-ink-dim'
                      }`}>
                        {exerciseCompleted ? 'Ukończone' : 'Do uzupełnienia'}
                      </span>
                    </div>

                    {exercise.sets.length > 0 && (
                      <ul className="mt-2 space-y-1 text-sm">
                        {exercise.sets.map(set => (
                          <li key={set.id}>
                            Seria {set.setNumber}: {set.weight} kg × {set.reps} powt.
                            {set.rpe != null && ` · RPE ${set.rpe}`}
                          </li>
                        ))}
                      </ul>
                    )}

                    <div className="mt-3 flex gap-2">
                      {exercise.sets.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setEditingExerciseIds(previous => new Set(previous).add(exercise.userExerciseId))}
                          disabled={isEditing || deletingExerciseId === exercise.userExerciseId}
                          className="rounded-inner border border-rule bg-surface-2 px-3 py-1.5 text-sm disabled:opacity-50"
                        >
                          Edytuj
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void deleteExercise(exercise)}
                        disabled={deletingExerciseId === exercise.userExerciseId || savingExerciseId === exercise.userExerciseId}
                        className="rounded-inner border border-red-200 px-3 py-1.5 text-sm text-red-600 disabled:opacity-50"
                      >
                        {deletingExerciseId === exercise.userExerciseId ? 'Usuwanie...' : 'Usuń'}
                      </button>
                    </div>

                    {!isFutureDate && (exercise.sets.length === 0 || isEditing) && (
                      <div className="mt-3 space-y-2 border-t border-rule pt-3">
                        <div className="flex items-center gap-2">
                          <label htmlFor={`set-count-${exercise.userExerciseId}`} className="text-sm">
                            Liczba serii
                          </label>
                          <input
                            id={`set-count-${exercise.userExerciseId}`}
                            type="number"
                            min={1}
                            max={20}
                            value={rows.length}
                            onChange={event => resizeRows(exercise, Number(event.target.value))}
                            className="w-16 rounded-inner border border-rule bg-surface px-2 py-1"
                          />
                        </div>

                        {rows.map((row, index) => (
                          <div key={index} className="grid grid-cols-3 gap-2">
                            <label className="text-xs text-ink-dim">
                              Kg
                              <input
                                inputMode="decimal"
                                aria-label={`${exercise.exerciseName} seria ${index + 1} ciężar`}
                                value={row.weight}
                                onChange={event => updateRow(exercise.userExerciseId, index, 'weight', event.target.value)}
                                className="mt-1 w-full rounded-inner border border-rule bg-surface px-2 py-1.5 text-sm text-ink"
                              />
                            </label>
                            <label className="text-xs text-ink-dim">
                              Powtórzenia
                              <input
                                inputMode="numeric"
                                aria-label={`${exercise.exerciseName} seria ${index + 1} powtórzenia`}
                                value={row.reps}
                                onChange={event => updateRow(exercise.userExerciseId, index, 'reps', event.target.value)}
                                className="mt-1 w-full rounded-inner border border-rule bg-surface px-2 py-1.5 text-sm text-ink"
                              />
                            </label>
                            <label className="text-xs text-ink-dim">
                              RPE
                              <input
                                inputMode="decimal"
                                aria-label={`${exercise.exerciseName} seria ${index + 1} RPE`}
                                value={row.rpe}
                                onChange={event => updateRow(exercise.userExerciseId, index, 'rpe', event.target.value)}
                                className="mt-1 w-full rounded-inner border border-rule bg-surface px-2 py-1.5 text-sm text-ink"
                              />
                            </label>
                          </div>
                        ))}

                        {rowErrors[exercise.userExerciseId] && (
                          <p className="text-sm text-red-600" role="alert">
                            {rowErrors[exercise.userExerciseId]}
                          </p>
                        )}
                        <div className="flex gap-2">
                          {isEditing && (
                            <button
                              type="button"
                              onClick={() => cancelEditingExercise(exercise)}
                              disabled={savingExerciseId === exercise.userExerciseId}
                              className="rounded-inner border border-rule px-3 py-1.5 text-sm disabled:opacity-50"
                            >
                              Anuluj
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void saveExerciseSets(exercise)}
                            disabled={savingExerciseId === exercise.userExerciseId}
                            className="rounded-inner bg-primary px-3 py-1.5 text-sm font-medium text-primary-ink disabled:opacity-60"
                          >
                            {savingExerciseId === exercise.userExerciseId ? 'Zapisywanie...' : 'Zapisz serie'}
                          </button>
                        </div>
                      </div>
                    )}

                    {exercise.sets.length === 0 && isFutureDate && (
                      <p className="mt-3 border-t border-rule pt-3 text-sm text-ink-dim">
                        Serie można zapisać w dniu treningu.
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setAiOpen(true)}
          className="rounded-inner bg-muscle-secondary px-3 py-2 text-sm font-medium disabled:opacity-50"
        >
          AI Trainer
        </button>
        <button
          type="button"
          onClick={() => setPickerOpen(true)}
          className="rounded-inner bg-muscle-secondary px-3 py-2 text-sm font-medium disabled:opacity-50"
        >
          Ręcznie
        </button>
        <button
          type="button"
          onClick={() => void openTemplatePicker()}
          disabled={loadingTemplates}
          className="rounded-inner bg-muscle-secondary px-3 py-2 text-sm font-medium disabled:opacity-50"
        >
          {loadingTemplates ? 'Ładowanie szablonów...' : 'Z szablonu'}
        </button>
        <Link
          to="/trening/szablony/nowy"
          className="rounded-inner bg-primary px-3 py-2 text-sm font-medium text-primary-ink"
        >
          Dodaj szablon
        </Link>
      </div>

      {templatePickerOpen && (
        <div className="card space-y-3 p-4">
          <div className="flex items-center justify-between">
            <h2 className="font-medium">Dodaj szablon do wybranego dnia</h2>
            <button type="button" onClick={() => setTemplatePickerOpen(false)} className="text-sm text-ink-dim">
              Zamknij
            </button>
          </div>
          {templates.length === 0 ? (
            <p className="text-sm text-ink-dim">Nie masz jeszcze szablonów.</p>
          ) : (
            <ul className="space-y-2">
              {templates.map(template => (
                <li key={template.id} className="flex items-center justify-between gap-3">
                  <span className="text-sm">{template.name} · {template.exerciseCount} ćwiczeń</span>
                  <button
                    type="button"
                    onClick={() => void handleAddTemplate(template.id)}
                    disabled={addingTemplateId !== null}
                    className="rounded-inner bg-primary px-3 py-1.5 text-sm text-primary-ink disabled:opacity-60"
                  >
                    {addingTemplateId === template.id ? 'Dodawanie...' : 'Dodaj'}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <ExercisePicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={handleManualSelect}
      />
      {aiOpen && (
        <AITrainerDrawer
          isOpen
          onClose={() => setAiOpen(false)}
          onSave={handleAiSave}
          initialDay={new Date(`${selectedDate}T00:00:00`)}
          lockDay
        />
      )}
    </section>
  )
}

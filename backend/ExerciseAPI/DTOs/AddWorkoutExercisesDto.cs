using System.ComponentModel.DataAnnotations;

namespace ExerciseAPI.DTOs
{
    public class AddWorkoutExercisesDto
    {
        public DateTime Date { get; set; }

        [MinLength(1)]
        public List<int> ExerciseIds { get; set; } = new();
    }
}
